// O verificador do Protocol, copiado em vendor/, contra os dois produtos do demonstrador.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { submitExecution, workOnce } from "../src/index.ts";
import { connect, CONTEXT, type CallTool, type Json } from "../examples/estudio-audiovisual/common/protocol.ts";
import { agentsOf, PUBLISH_TOOL } from "../examples/estudio-audiovisual/estudio/agents.ts";
import { acceptLink, afterMessage } from "../examples/estudio-audiovisual/estudio/estudio.ts";
import { createLink, revokeLink, setEventsUrl } from "../examples/estudio-audiovisual/mural/mural.ts";
import { until } from "../examples/estudio-audiovisual/world.ts";
import { contextOf, eventOf, video, type World } from "./setup.ts";

export interface Line {
  id: string;
  level: string;
  status: "passou" | "falhou" | "não se aplica" | "não medido";
  detail?: string;
}
const { check, verdict } = await import(new URL("../examples/estudio-audiovisual/vendor/protocol-0.1.0/conformance/check.mjs", import.meta.url).href);
type Cause = { correlation_id: string; causation_id: string; hop: number } | undefined;

const callerWith = (url: string, tokens: Record<string, string>) => (name: string, args: Json, { meta, headers, credential = "valid" }: Json) => connect(`${url}/mcp`, tokens[credential]!)(name, args, { meta, headers });

/** O Mural, no processo dele, por HTTP. */
async function muralTarget(world: World) {
  const [organization, other] = [randomUUID(), randomUUID()];
  const [valid, second, revoked] = [await createLink(world.muralDeps, organization, ["posts.publish", "posts.published"]), await createLink(world.muralDeps, other, ["posts.publish"]), await createLink(world.muralDeps, organization, [])];
  await revokeLink(world.muralDeps, organization, revoked.link_id);
  // Quem recebe os eventos do Mural: guarda tudo e responde 500 às primeiras entregas do que está sendo observado.
  const received: { headers: Json; body: string }[] = [];
  let watched = "";
  let failures = 0;
  const receiver = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (JSON.parse(body).causationid !== watched) return void response.writeHead(204).end();
    received.push({ headers: request.headers, body });
    response.writeHead(received.length <= failures ? 500 : 204).end();
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  await setEventsUrl(world.muralDeps, organization, valid.link_id, `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`);
  const callTool = callerWith(world.mural.url, { valid: valid.token, none: "", other: second.token, revoked: revoked.token });
  return {
    callTool,
    credentials: ["none", "other", "revoked"],
    action: {
      tool: PUBLISH_TOOL, exclusive: true, args: () => ({ first: video(), second: video() }),
      effects: async () => (await world.muralDb.admin("select count(*)::int as n from mural.posts where organization_id = $1", [organization])).rows[0].n,
    },
    // O Mural só tem uma ação, e o efeito dela é no próprio banco.
    otherAction: false,
    uncertainAction: false,
    producer: { secret: valid.event_secret },
    async captureEvents(options: { failures?: number; cause?: Cause }) {
      const key = options.cause?.causation_id ?? randomUUID();
      [received.length, failures, watched] = [0, options.failures ?? 0, key];
      const context = contextOf({ idempotency_key: key, ...(options.cause && { correlation_id: options.cause.correlation_id, hop: options.cause.hop }) });
      await callTool(PUBLISH_TOOL, video(), { meta: { [CONTEXT]: context }, headers: {} });
      await until("a entrega do evento", async () => received.length > failures, 8000);
      return [...received];
    },
    close: () => (receiver.closeAllConnections(), receiver.close()),
  };
}

/** O estúdio: eventos e manifesto por HTTP; ao pedir uma ação, o verificador fica no lugar da rede. */
async function estudioTarget(world: World) {
  await world.reset();
  const other = await world.newOrganization();
  const offer = (organization: string) => createLink(world.muralDeps, organization, []).then((made) => ({ ...made, url: "http://127.0.0.1:9" }));
  const peer = await offer(randomUUID());
  const valid = await acceptLink(world.deps, world.organization, peer);
  const second = await acceptLink(world.deps, other, await offer(randomUUID()));
  const revoked = await acceptLink(world.deps, other, await offer(randomUUID()));
  await world.db.admin("update estudio.links set revoked_at = now() where id = $1", [revoked.link_id]);
  const example = eventOf(peer.source);
  return {
    callTool: callerWith(world.url, { valid: valid.token, none: "", other: second.token, revoked: revoked.token }),
    credentials: ["none", "other", "revoked"],
    deliverEvent: ({ headers, body }: { headers: Record<string, string>; body: string }) => fetch(`${world.url}/events/${valid.link_id}`, { method: "POST", headers, body }).then(({ status }) => ({ status })),
    consumer: {
      secret: peer.event_secret, source: peer.source,
      event: () => ({ type: example.type, dataschema: example.dataschema, data: { ...example.data, execution_id: randomUUID() } }),
      reactions: async () => (await world.drain(), world.count("estudio.returns")),
    },
    callerTool: PUBLISH_TOOL,
    async runAction(fake: { callTool: CallTool }, { cause }: { cause?: Cause }) {
      world.deps.connect = () => (name, args, options) => fake.callTool(name, args, options);
      const { execution } = await world.org((q) => submitExecution(q, {
        kind: "publicar", agent: "distribuicao", goal: "Publicar o vídeo no produto vinculado", input: { delivery_id: randomUUID(), ...video() }, now: world.deps.now!(),
        ...(cause && afterMessage({ id: cause.causation_id, correlation_id: cause.correlation_id, hop: cause.hop })),
      }));
      // Todas as tentativas, e não só a primeira: é na repetição que se erra.
      for (let turn = 0; turn < 5; turn += 1) {
        const worked = await workOnce({ system: world.deps.system, forOrganization: world.deps.forOrganization, handlers: { publicar: agentsOf(world.deps).publicar! }, now: world.deps.now! });
        if (worked?.state !== "submitted") break;
        world.advance(600);
      }
      const [effect] = await world.rows("select outcome from autonomy.effects where operation = $1", [`${execution.id}/publicar`]);
      return { outcome: effect?.outcome };
    },
  };
}

export async function conformance(world: World): Promise<{ product: string; profile: string; verdict: string; report: Line[] }[]> {
  const results: { product: string; profile: string; verdict: string; report: Line[] }[] = [];
  const judge = async (product: string, profile: string, target: unknown) => {
    const report = (await check(profile, target)) as Line[];
    results.push({ product, profile, verdict: verdict(report) as string, report });
  };
  const mural = await muralTarget(world);
  for (const profile of ["actions-receiver", "events-producer"]) await judge("mural", profile, mural);
  mural.close();
  for (const profile of ["actions-caller", "events-consumer"]) await judge("estudio", profile, await estudioTarget(world));
  return results;
}
