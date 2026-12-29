// O estúdio: o que as pessoas fazem nele (pedir, decidir, vincular) e o que chega de fora.
import { cancelExecution, causedBy, decideApproval, provideInput, recordEvent, setBudget, submitExecution, type Approval, type Execution, type Query, type Transact } from "../../../src/index.ts";
import { hashOf, newToken, open, seal } from "../common/db.ts";
import { answer, connect, MAX_HOP, signatureHolds, VERSION, violations, type CallTool, type Json, type Routes } from "../common/protocol.ts";
import type { MediaProvider } from "../provider.ts";

export interface EstudioDeps {
  system: Transact;
  forOrganization: (organizationId: string) => Transact;
  provider: MediaProvider;
  installation_id: string;
  key: string;
  /** Como falar com o outro produto. Trocável para o verificador de conformidade ficar no lugar da rede. */
  connect?: (link: Link) => CallTool;
  /** Só para os testes adiantarem o relógio. */
  now?: () => Date;
}
export interface Link {
  id: string;
  peer_url: string;
  sealed_peer_token: string;
}

export const UNIT = "usd_cents";
/** A versão dos agentes: mudou o que eles fazem, mude aqui. Aparece no evento de fim de cada execução. */
export const AGENT_VERSION = "1";
export const scopeOf = (executionId: string): string => `execucao/${executionId}`;
export const at = (deps: EstudioDeps): { now?: Date } => (deps.now ? { now: deps.now() } : {});

/** O que decorre de uma mensagem de outro produto leva a correlação dela, aponta para ela e conta um salto. */
export const afterMessage = (message: { id: string; correlation_id: string; hop: number }) => ({
  correlation_id: message.correlation_id,
  causation_id: message.id,
  hop: message.hop + 1,
  max_hop: MAX_HOP + 1,
});

/** Uma pessoa pede um vídeo. O mesmo `order_id` é o mesmo pedido. */
export async function submitOrder(deps: EstudioDeps, organizationId: string, order: { order_id: string; theme: string; budget: number }): Promise<Execution> {
  return deps.forOrganization(organizationId)(async (q) => {
    const { execution, created } = await submitExecution(q, {
      kind: "pedido", agent: "direcao", agent_version: AGENT_VERSION, goal: `Entregar um vídeo aprovado sobre: ${order.theme}`, input: { theme: order.theme },
      dedupe_key: `pedido/${order.order_id}`, budget: { unit: UNIT, limit: order.budget }, ...at(deps),
    });
    if (created) {
      await setBudget(q, { scope: scopeOf(execution.id), unit: UNIT, limit: order.budget });
      await recordEvent(q, { type: "estudio.pedido.recebido", subject: execution.id, data: { goal: execution.goal, budget: order.budget }, correlation_id: execution.correlation_id, causation_id: execution.id });
    }
    return execution;
  });
}

export class Forbidden extends Error {}

/**
 * Uma pessoa decide sobre o conteúdo que viu. A decisão, a resposta à execução que espera e o que se
 * aprende com a observação entram juntos. Negar com observação pede outra versão; sem ela, encerra.
 */
export async function decide(q: Query, input: { approval: Approval; decision: "approved" | "denied"; person: string; note?: string; now?: Date }) {
  const { rows } = await q("select 1 from estudio.approvers where person = $1", [input.person]);
  if (!rows[0]) throw new Forbidden(`${input.person} não pode decidir`);
  const now = input.now ? { now: input.now } : {};
  const result = await decideApproval(q, { id: input.approval.id, content_hash: input.approval.content_hash, decision: input.decision, decided_by: input.person, ...(input.note && { reason: input.note }), ...now });
  if (!result.ok) return result;
  const { content } = JSON.parse(result.approval.content);
  const shorter = input.decision === "denied" && /curto/i.test(input.note ?? "");
  if (shorter) {
    await q(
      `insert into estudio.memory (key, value, learned_from) values ('duration_seconds', '30', $1)
       on conflict (organization_id, key) do update set value = excluded.value, learned_from = excluded.learned_from`,
      [input.approval.id],
    );
  }
  await recordEvent(q, {
    type: "estudio.aprovacao.decidida", subject: input.approval.id, correlation_id: result.approval.correlation_id, causation_id: content.execution_id,
    data: { decision: input.decision, decided_by: input.person, version: content.version, content_hash: result.approval.content_hash, learned: shorter },
  });
  await provideInput(q, { execution_id: content.execution_id, name: `aprovacao-v${content.version}`, value: { decision: input.decision, note: input.note ?? null }, ...now });
  return result;
}

export const cancelOrder = (deps: EstudioDeps, organizationId: string, id: string) => deps.forOrganization(organizationId)((q) => cancelExecution(q, id, at(deps)));

/** Uma pessoa do estúdio cola o que a do Mural lhe passou. Devolve o que ela leva de volta. */
export async function acceptLink(deps: EstudioDeps, organizationId: string, peer: { url: string; token: string; event_secret: string; source: string }) {
  const token = newToken();
  const { rows } = await deps.forOrganization(organizationId)((q) =>
    q("insert into estudio.links (token_hash, peer_url, peer_source, sealed_peer_token, sealed_event_secret) values ($1, $2, $3, $4, $5) returning id",
      [hashOf(token), peer.url, peer.source, seal(deps.key, peer.token), seal(deps.key, peer.event_secret)]));
  return { link_id: rows[0].id as string, token };
}

export async function activeLink(q: Query): Promise<Link | null> {
  const { rows } = await q("select id, peer_url, sealed_peer_token from estudio.links where revoked_at is null order by id limit 1");
  return rows[0] ?? null;
}
export const peerOf = (deps: EstudioDeps, link: Link): CallTool => deps.connect?.(link) ?? connect(link.peer_url, open(deps.key, link.sealed_peer_token));

/** A que tipo de evento o estúdio reage, e o que faz, na transação que grava o evento. */
const REACTIONS: Record<string, { schema: string; react: (deps: EstudioDeps, q: Query, linkId: string, event: Json) => Promise<unknown> }> = {
  "desklabs.execution.completed.v1": {
    schema: "event.execution.completed.v1",
    react: (deps, q, _linkId, event) =>
      submitExecution(q, {
        kind: "retorno", agent: "atendimento", agent_version: AGENT_VERSION, goal: "Ligar o que o outro produto contou ao pedido que o causou",
        input: { event_id: event.id, resource_id: event.data.resource?.id ?? null }, ...afterMessage({ id: event.id, correlation_id: event.correlationid, hop: event.hop }), ...at(deps),
      }),
  },
  "desklabs.link.revoked.v1": {
    schema: "event.link.revoked.v1",
    react: (_deps, q, linkId) => q("update estudio.links set revoked_at = clock_timestamp() where id = $1", [linkId]),
  },
};

/** Recebe os bytes de um evento. Grava antes de responder 2xx; o trabalho que ele causa vai para a fila. */
export async function receiveEvent(deps: EstudioDeps, linkId: string, headers: Record<string, string>, body: string): Promise<number> {
  const { rows } = await deps.system((q) => q("select organization_id, peer_source, sealed_event_secret from estudio.links where id = $1 and revoked_at is null", [linkId]));
  const link = rows[0];
  if (!link || !signatureHolds(open(deps.key, link.sealed_event_secret), headers, body)) return 401;
  const event = JSON.parse(body) as Json;
  const reaction = REACTIONS[event.type];
  if (violations("event", event).length > 0 || event.id !== headers["webhook-id"]) return 400;
  if (reaction && violations(reaction.schema, event.data).length > 0) return 400;
  if (event.source !== link.peer_source) return 403;
  return deps.forOrganization(link.organization_id)(async (q) => {
    const { recorded, event: stored } = await recordEvent(q, {
      id: event.id, source: event.source, type: event.type, subject: event.subject, data: event.data,
      correlation_id: event.correlationid, causation_id: event.causationid, hop: event.hop, max_hop: 1000, occurred_at: new Date(event.time),
    });
    if (!recorded) return 200;
    // Tipo que ainda não se conhece, ou cadeia longa demais: fica registrado, e ninguém reage.
    if (!reaction || event.hop > MAX_HOP) {
      await recordEvent(q, { type: "estudio.evento.ignorado", subject: event.id, data: { type: event.type, reason: reaction ? "hop_limit_exceeded" : "unknown_type" }, ...causedBy(stored), max_hop: 1000 });
      return 202;
    }
    await reaction.react(deps, q, linkId, event);
    return 202;
  });
}

export const estudioRoutes = (deps: EstudioDeps): Routes => ({
  tools: [{ name: "desklabs_get_manifest", description: "O que esta credencial alcança.", inputSchema: { type: "object", properties: {} } }],
  async call(token) {
    const { rows } = await deps.system((q) => q("select id from estudio.links where token_hash = $1 and revoked_at is null", [hashOf(token)]));
    if (!rows[0]) return { httpStatus: 401 };
    return answer({
      protocol: { version: VERSION, compatible: [VERSION], profiles: ["core", "actions-caller", "events-consumer"] },
      product: { name: "estudio", version: "0.0.0" }, installation_id: deps.installation_id, link: { id: rows[0].id, granted: [] },
      capabilities: [], limits: { max_hop: MAX_HOP, event_dedup_seconds: 7 * 86_400 },
    });
  },
  event: (linkId, headers, body) => receiveEvent(deps, linkId, headers, body),
});
