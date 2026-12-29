// Mural: o segundo produto, simulado. Publica vídeos quando um produto vinculado pede.
// Efeito e recibo estão no mesmo banco, então entram na mesma transação.
import { randomUUID } from "node:crypto";
import type { Query, Transact } from "../../../src/index.ts";
import { hashOf, newToken, open, seal } from "../common/db.ts";
import { answer, CONTEXT, MAX_HOP, problem, RECEIPT, refuse, sign, speaks, VERSION, violations, type Json, type Routes } from "../common/protocol.ts";

export interface MuralDeps {
  system: Transact;
  forOrganization: (organizationId: string) => Transact;
  installation_id: string;
  /** Cifra o segredo guardado. */
  key: string;
}
interface Link {
  id: string;
  organization_id: string;
  granted: string[];
}

const TTL_SECONDS = 7 * 86_400;
const CAPABILITIES: Json[] = [
  { name: "posts.publish", kind: "action", version: "1", tool: "mural_publish", effect: "reversible", requires_approval: false, idempotency: { honored: true, ttl_seconds: TTL_SECONDS } },
  { name: "posts.published", kind: "event", version: "1", event_type: "desklabs.execution.completed.v1" },
];
const sourceOf = (deps: MuralDeps, linkId: string): string => `urn:desklabs:mural:${deps.installation_id}:${linkId}`;

/** Ato de uma pessoa do Mural. O token e o segredo aparecem só aqui. */
export async function createLink(deps: MuralDeps, organizationId: string, granted: string[]) {
  const token = newToken();
  const event_secret = `whsec_${Buffer.from(newToken()).toString("base64")}`;
  const { rows } = await deps.forOrganization(organizationId)((q) =>
    q("insert into mural.links (organization_id, token_hash, granted, sealed_event_secret) values ($1, $2, $3, $4) returning id", [organizationId, hashOf(token), granted, seal(deps.key, event_secret)]));
  return { link_id: rows[0].id as string, token, event_secret, source: sourceOf(deps, rows[0].id) };
}
export const setEventsUrl = (deps: MuralDeps, organizationId: string, linkId: string, url: string) =>
  deps.forOrganization(organizationId)((q) => q("update mural.links set events_url = $2 where id = $1", [linkId, url]));

/** Ato de uma pessoa do Mural. Vale já na próxima chamada; o evento só avisa. */
export const revokeLink = (deps: MuralDeps, organizationId: string, linkId: string) =>
  deps.forOrganization(organizationId)(async (q) => {
    await q("update mural.links set revoked_at = clock_timestamp() where id = $1", [linkId]);
    await emit(deps, q, { id: linkId, organization_id: organizationId }, "link.revoked", { subject: linkId, correlation_id: randomUUID(), hop: 0 }, { link_id: linkId, reason: "person" });
  });

/** O evento nasce na transação do fato, com o corpo pronto: reenviar é mandar os mesmos bytes. */
async function emit(deps: MuralDeps, q: Query, link: Pick<Link, "id" | "organization_id">, fact: string, chain: { subject: string; correlation_id: string; causation_id?: string; hop: number }, data: Json): Promise<void> {
  const event = {
    specversion: "1.0", id: randomUUID(), source: sourceOf(deps, link.id), type: `desklabs.${fact}.v1`, time: new Date().toISOString(),
    datacontenttype: "application/json", dataschema: `urn:desklabs:protocol:0.1:event.${fact}.v1`, subject: chain.subject,
    correlationid: chain.correlation_id, ...(chain.causation_id && { causationid: chain.causation_id }), hop: chain.hop, data,
  };
  await q("insert into mural.outbox (id, organization_id, link_id, type, body) values ($1, $2, $3, $4, $5)", [event.id, link.organization_id, link.id, event.type, JSON.stringify(event)]);
}

async function publish(deps: MuralDeps, link: Link, args: Json, context: Json | undefined, header: string | undefined): Promise<Json> {
  if (!link.granted.includes("posts.publish")) return refuse("forbidden", "o vínculo não concede posts.publish");
  if (context) {
    if (!speaks([VERSION], context.protocol_version)) return refuse("unsupported_version");
    const wrong = violations("context", context);
    if (wrong.length > 0) return refuse("invalid_request", wrong.join("; "));
    if (header && header !== context.idempotency_key) return refuse("invalid_request", "Idempotency-Key diferente da chave do contexto");
    if (context.hop > MAX_HOP) return refuse("hop_limit_exceeded");
  }
  const { video_id, title, duration_seconds } = args;
  if (typeof video_id !== "string" || typeof title !== "string" || !Number.isInteger(duration_seconds)) return refuse("invalid_request", "video_id, title e duration_seconds são obrigatórios");
  const body = JSON.stringify(["mural_publish", video_id, title, duration_seconds]);

  return deps.forOrganization(link.organization_id)(async (q) => {
    const key = context?.idempotency_key;
    const withReceipt = (receipt: Json): Json => ({ content: [{ type: "text", text: receipt.outcome }], isError: receipt.state === "rejected", _meta: { [RECEIPT]: receipt } });
    // O recibo vem antes de qualquer pré-condição: quem repete encontra o vídeo já publicado por si mesmo.
    const kept = async (): Promise<Json | undefined> => {
      const { rows } = await q("select body, receipt from mural.receipts where link_id = $1 and idempotency_key = $2", [link.id, key]);
      if (!rows[0]) return undefined;
      return rows[0].body === body ? withReceipt({ ...rows[0].receipt, deduplicated: true }) : refuse("idempotency_conflict");
    };
    if (context) {
      const known = await kept();
      if (known) return known;
      if (context.expires_at && Date.parse(context.expires_at) <= Date.now()) return refuse("expired");
      const reserved = await q("insert into mural.receipts (organization_id, link_id, idempotency_key, body) values ($1, $2, $3, $4) on conflict do nothing returning 1", [link.organization_id, link.id, key, body]);
      if (!reserved.rows[0]) return (await kept())!;
    }
    const { rows } = await q(
      "insert into mural.posts (organization_id, video_id, title, duration_seconds, correlation_id) values ($1, $2, $3, $4, $5) on conflict (organization_id, video_id) do nothing returning id",
      [link.organization_id, video_id, title, duration_seconds, context?.correlation_id ?? null],
    );
    const post = rows[0]?.id as string | undefined;
    if (post) {
      const chain = context ? { correlation_id: context.correlation_id, causation_id: context.idempotency_key, hop: context.hop + 1 } : { correlation_id: randomUUID(), hop: 0 };
      await emit(deps, q, link, "execution.completed", { subject: post, ...chain }, { execution_id: post, capability: "posts.publish", state: "completed", outcome: "applied", resource: { type: "post", id: post } });
    }
    if (!context) return post ? answer({ post_id: post }) : { isError: true, content: [{ type: "text", text: "vídeo já publicado" }] };
    const receipt = {
      protocol_version: VERSION, receipt_id: randomUUID(), idempotency_key: key, correlation_id: context.correlation_id, deduplicated: false, occurred_at: new Date().toISOString(),
      ...(post
        ? { state: "completed", outcome: "applied", execution_id: post, resource: { type: "post", id: post } }
        : { state: "rejected", outcome: "not_applied", error: problem("invalid_request", "vídeo já publicado") }),
    };
    await q("update mural.receipts set receipt = $3 where link_id = $1 and idempotency_key = $2", [link.id, key, receipt]);
    return withReceipt(receipt);
  });
}

const input = (properties: Json, required: string[]): Json => ({ type: "object", properties, required });
export const muralRoutes = (deps: MuralDeps): Routes => ({
  tools: [
    { name: "desklabs_get_manifest", description: "O que esta credencial alcança.", inputSchema: input({}, []) },
    { name: "desklabs_get_receipt", description: "O recibo de uma chave.", inputSchema: input({ idempotency_key: { type: "string" } }, ["idempotency_key"]) },
    { name: "mural_publish", description: "Publica um vídeo no mural.", inputSchema: input({ video_id: { type: "string" }, title: { type: "string" }, duration_seconds: { type: "integer" } }, ["video_id", "title", "duration_seconds"]) },
  ],
  async call(token, name, args, meta, header) {
    // A organização sai da credencial. Nada do corpo a muda.
    const { rows } = await deps.system((q) => q("select id, organization_id, granted from mural.links where token_hash = $1 and revoked_at is null", [hashOf(token)]));
    const link = rows[0] as Link | undefined;
    if (!link) return { httpStatus: 401 };
    if (name === "mural_publish") return publish(deps, link, args, meta[CONTEXT], header);
    if (name === "desklabs_get_manifest") {
      return answer({
        protocol: { version: VERSION, compatible: [VERSION], profiles: ["core", "actions-receiver", "events-producer"] },
        product: { name: "mural", version: "0.0.0" }, installation_id: deps.installation_id, link: { id: link.id, granted: link.granted },
        capabilities: CAPABILITIES.filter((one) => link.granted.includes(one.name)), limits: { max_hop: MAX_HOP },
      });
    }
    if (violations("get-receipt.input", args).length > 0) return refuse("invalid_request", "idempotency_key precisa ser UUID");
    const found = await deps.forOrganization(link.organization_id)((q) => q("select receipt from mural.receipts where link_id = $1 and idempotency_key = $2", [link.id, args.idempotency_key]));
    // A chave e o efeito entram na mesma transação, e nenhum recibo é apagado: não achar prova que nada valeu até aqui.
    return answer(found.rows[0] ? { found: true, absence_is_proof: false, receipt: found.rows[0].receipt } : { found: false, absence_is_proof: true });
  },
});

/** Entrega um evento pendente. `false`: não havia nenhum na hora. */
export async function deliverOne(deps: MuralDeps, retry_ms = 1000): Promise<boolean> {
  return deps.system(async (q) => {
    const { rows } = await q(
      `select o.id, o.body, o.attempts, l.events_url, l.sealed_event_secret from mural.outbox o join mural.links l on l.id = o.link_id
        where o.delivered_at is null and o.next_at <= clock_timestamp() and l.events_url is not null
          and (l.revoked_at is null or o.type = 'desklabs.link.revoked.v1')
        order by o.next_at limit 1 for update of o skip locked`,
    );
    const event = rows[0];
    if (!event) return false;
    let status = 0;
    let retryAfter = 0;
    try {
      // Sem segredo legível, `open` lança e nada sai: evento nunca vai sem assinatura.
      const headers = sign(open(deps.key, event.sealed_event_secret), event.id, event.body);
      const response = await fetch(event.events_url, { method: "POST", headers, body: event.body, signal: AbortSignal.timeout(2000) });
      status = response.status;
      retryAfter = Number(response.headers.get("retry-after")) || 0;
    } catch (error) {
      console.error(`mural: evento ${event.id} não entregue: ${(error as Error).message}`);
    }
    if (status >= 200 && status < 300) await q("update mural.outbox set delivered_at = clock_timestamp(), attempts = attempts + 1 where id = $1", [event.id]);
    else if (status === 410) await q("update mural.links set events_url = null where events_url = $1", [event.events_url]);
    else {
      const wait = Math.max(retryAfter * 1000, Math.min(3_600_000, retry_ms * 2 ** event.attempts));
      await q("update mural.outbox set attempts = attempts + 1, next_at = clock_timestamp() + make_interval(secs => $2) where id = $1", [event.id, wait / 1000]);
    }
    return true;
  });
}
