// O mundo de cada cenário: o estúdio neste processo, com o relógio adiantável, e o Mural em outro.
import { randomUUID } from "node:crypto";
import { listPendingApprovals, workOnce, type Approval, type Execution, type ExecutionState, type Transact } from "../src/index.ts";
import { connect, serve, VERSION, type CallTool, type Json } from "../examples/estudio-audiovisual/common/protocol.ts";
import { agentsOf } from "../examples/estudio-audiovisual/estudio/agents.ts";
import { decide, estudioRoutes, submitOrder, type EstudioDeps } from "../examples/estudio-audiovisual/estudio/estudio.ts";
import type { MuralDeps } from "../examples/estudio-audiovisual/mural/mural.ts";
import { httpProvider, startSimulatedProvider, type SimulatedProvider } from "../examples/estudio-audiovisual/provider.ts";
import { depsOf, estudioDb, estudioDeps, link, lossyNetwork, muralDb, processEnv, start, type Running } from "../examples/estudio-audiovisual/world.ts";

interface OrderInput {
  theme?: string;
  budget?: number;
  order_id?: string;
  organization?: string;
}
export const PERSON = "pessoa:1";

export async function setup() {
  const db = await estudioDb();
  const muralBase = await muralDb();
  const muralDeps: MuralDeps = depsOf(muralBase);
  const mural = await start("mural", { ...processEnv(muralBase, muralDeps), RETRY_MS: "50" });
  const deps: EstudioDeps = estudioDeps(db, "");
  let skew = 0;
  let current = "";
  deps.now = () => new Date(Date.now() + skew);
  const { server, url } = await serve(estudioRoutes(deps));

  const cleanups: (() => unknown)[] = [];
  const world = {
    db, deps, muralDeps, url, mural, muralDb: muralBase,
    provider: undefined as unknown as SimulatedProvider,
    get organization(): string {
      return current;
    },
    org: undefined as unknown as Transact,

    /** Banco do estúdio limpo, provedor novo, organização nova e relógio certo. */
    async reset(): Promise<void> {
      await world.cleanup();
      await db.admin("truncate autonomy.executions, autonomy.effects, autonomy.approvals, autonomy.budgets, autonomy.events, estudio.approvers, estudio.memory, estudio.deliveries, estudio.links, estudio.returns cascade");
      skew = 0;
      delete deps.connect;
      world.provider = await startSimulatedProvider();
      cleanups.push(world.provider.close);
      deps.provider = httpProvider(world.provider.url);
      current = await world.newOrganization();
      world.org = db.forOrganization(current);
    },
    async newOrganization(): Promise<string> {
      const id = randomUUID();
      await db.admin("insert into estudio.approvers (organization_id, person) values ($1, $2)", [id, PERSON]);
      return id;
    },
    advance: (seconds: number): void => void (skew += seconds * 1000),

    /** Trabalha até não haver nada pronto na hora. */
    async drain(): Promise<{ kind: string; state: ExecutionState | "lease_lost" }[]> {
      const done = [];
      for (let turn = 0; turn < 200; turn += 1) {
        const worked = await workOnce({ system: deps.system, forOrganization: deps.forOrganization, handlers: agentsOf(deps), now: deps.now! });
        if (!worked) return done;
        done.push({ kind: worked.execution.kind, state: worked.state });
      }
      throw new Error("a fila não esvazia");
    },
    /** Um processo do estúdio de verdade, com o mesmo banco. */
    async process(): Promise<Running> {
      const running = await start("estudio", { ...processEnv(db, deps), PROVIDER_URL: world.provider.url, LEASE_SECONDS: "10" });
      cleanups.push(running.kill);
      return running;
    },

    order: (input: OrderInput = {}): Promise<Execution> =>
      submitOrder(deps, input.organization ?? current, { order_id: input.order_id ?? randomUUID(), theme: input.theme ?? "cafeteria", budget: input.budget ?? 300 }),
    async pendingApproval(organization = current): Promise<Approval | undefined> {
      return (await db.forOrganization(organization)((q) => listPendingApprovals(q, { now: deps.now!() })))[0];
    },
    decide: (approval: Approval, decision: "approved" | "denied", options: { note?: string; person?: string; organization?: string } = {}): ReturnType<typeof decide> =>
      db.forOrganization(options.organization ?? current)((q) => decide(q, { approval, decision, person: options.person ?? PERSON, now: deps.now!(), ...(options.note && { note: options.note }) })),
    /** Do pedido à entrega, com a pessoa aprovando. */
    async deliver(input: OrderInput = {}): Promise<Execution> {
      const order = await world.order(input);
      await world.drain();
      await world.decide((await world.pendingApproval(input.organization))!, "approved", input.organization ? { organization: input.organization } : {});
      await world.drain();
      return order;
    },

    rows: async (sql: string, params: unknown[] = []): Promise<any[]> => (await db.admin(sql, params)).rows,
    execution: async (kind: string): Promise<any> => (await db.admin("select * from autonomy.executions where kind = $1 order by created_at desc limit 1", [kind])).rows[0],
    count: async (from: string): Promise<number> => (await db.admin(`select count(*)::int as n from ${from}`)).rows[0].n,

    /** Vincula a organização do estúdio a uma nova do Mural, por uma rede que sabe perder resposta. */
    async linkPeer(granted?: string[], organization = current) {
      const network = await lossyNetwork(mural.url);
      cleanups.push(network.close);
      const muralOrganization = randomUUID();
      const made = await link(deps, muralDeps, { estudio: organization, mural: muralOrganization }, { estudio: url, mural: network.url }, granted);
      const posts = async (): Promise<any[]> => (await muralBase.admin("select * from mural.posts where organization_id = $1", [muralOrganization])).rows;
      return { ...made, network, organization: muralOrganization, posts, call: connect(`${mural.url}/mcp`, made.mural.token) as CallTool };
    },
    async cleanup(): Promise<void> {
      for (const close of cleanups.splice(0).reverse()) await close();
    },
    async close(): Promise<void> {
      await world.cleanup();
      await mural.kill();
      server.closeAllConnections();
      server.close();
      await muralBase.close();
      await db.close();
    },
  };
  return world;
}
export type World = Awaited<ReturnType<typeof setup>>;

export const contextOf = (patch: Json = {}): Json => ({
  protocol_version: VERSION, idempotency_key: randomUUID(), correlation_id: randomUUID(), hop: 0, actor: { product: "estudio", installation_id: randomUUID() }, ...patch,
});
export const video = () => ({ video_id: `video-${randomUUID()}`, title: "Teste", duration_seconds: 30 });

/** Um evento do Mural, montado à mão. */
export const eventOf = (source: string, patch: Json = {}): Json => ({
  specversion: "1.0", id: randomUUID(), source, type: "desklabs.execution.completed.v1", time: new Date().toISOString(), datacontenttype: "application/json",
  dataschema: "urn:desklabs:protocol:0.1:event.execution.completed.v1", correlationid: randomUUID(), hop: 1,
  data: { execution_id: randomUUID(), state: "completed", outcome: "applied" }, ...patch,
});
