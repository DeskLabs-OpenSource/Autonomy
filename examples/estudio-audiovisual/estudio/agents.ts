// Os agentes do estúdio. São funções fixas: nenhum chama modelo de linguagem. O que o exemplo prova é o
// que está em volta de um agente (passos, orçamento, aprovação, retomada), e não a qualidade do texto.
import {
  AutonomyError, closeSlice, consumeApproval, openSlice, recordEvent, releaseBudget, requestApproval, reserveBudget, runEffect, settleBudget, spawnChild, submitExecution,
  type CheckResult, type ChildrenResult, type ExecutionContext, type Handler, type Query, type SendResult,
} from "../../../src/index.ts";
import { CONTEXT, ERROR, PeerError, RECEIPT, speaks, VERSION, violations, type Json } from "../common/protocol.ts";
import { PRICES, type MediaKind } from "../provider.ts";
import { activeLink, at, peerOf, scopeOf, UNIT, type EstudioDeps } from "./estudio.ts";

const HOUR = 3600;
const DEFAULT_SECONDS = 45;
const MAX_VERSIONS = 3;
/** Maior que o prazo das chamadas (3 s no provedor, 5 s no par) e menor que a espera de uma nova tentativa (10 s). */
const FLIGHT_SECONDS = 8;
export const APPROVAL_SECONDS = 24 * HOUR;
export const PUBLISH_TOOL = "mural_publish";

interface Plan {
  title: string;
  seconds: number;
  scenes: string[];
}

const record = (q: Query, ctx: ExecutionContext, type: string, subject: string, data: Json) =>
  recordEvent(q, { type, subject, data: { agent: ctx.execution.agent, ...data }, correlation_id: ctx.execution.correlation_id, causation_id: ctx.execution.id, hop: ctx.execution.hop });

/** Entrega uma parte a outro agente, com a fatia do orçamento dela. */
async function delegate(q: Query, ctx: ExecutionContext, deps: EstudioDeps, part: { kind: string; agent: string; goal: string; input: Json; cents: number }): Promise<string> {
  const child = await spawnChild(q, ctx.lease, { kind: part.kind, agent: part.agent, goal: part.goal, input: part.input, budget: { unit: UNIT, limit: part.cents }, ...at(deps) });
  const slice = await openSlice(q, { from: scopeOf(ctx.execution.id), scope: scopeOf(child.id), unit: UNIT, limit: part.cents });
  if (!slice.ok) throw new AutonomyError("budget_exceeded", `faltam ${part.cents - slice.available} centavos para ${part.agent}`);
  await record(q, ctx, "estudio.parte.delegada", child.id, { to: part.agent, goal: part.goal, budget: part.cents });
  return child.id;
}

/** O que os filhos entregaram. Filho que não terminou bem encerra o pai: não há vídeo pela metade. */
function resultsOf({ children, timed_out }: ChildrenResult, ids: string[]): any[] {
  return ids.map((id) => {
    const child = children.find((one) => one.id === id)!;
    if (child.state !== "completed") throw new AutonomyError("child_failed", `${child.agent}: ${timed_out ? "passou do prazo" : `${child.state}, ${child.error}`}`, "never", "not_applied");
    return child.result;
  });
}

const pedido = (deps: EstudioDeps): Handler => async (ctx) => {
  const plan: Plan = await ctx.tx("plano", async (q) => {
    const { rows } = await q("select value from estudio.memory where key = 'duration_seconds'");
    const seconds = rows[0]?.value ?? DEFAULT_SECONDS;
    const theme = ctx.execution.input.theme as string;
    const made = { title: `Conheça: ${theme}`, seconds, scenes: [`abertura de ${theme}`, `${theme} em uso`, `chamada para ${theme}`] };
    await record(q, ctx, "estudio.plano.feito", ctx.execution.id, { ...made, from_memory: rows.length > 0 });
    return made;
  });

  const [narrationId, imagesId] = await ctx.tx("delegar-materiais", async (q) => [
    await delegate(q, ctx, deps, { kind: "narrativa", agent: "narrativa", goal: "Escrever e narrar o roteiro", input: plan, cents: PRICES.narration }),
    await delegate(q, ctx, deps, { kind: "visuais", agent: "recursos_visuais", goal: "Produzir uma imagem por cena", input: plan, cents: PRICES.image * plan.scenes.length }),
  ]);
  const [narration, images] = resultsOf(await ctx.waitForChildren("materiais", { deadline_seconds: HOUR }), [narrationId!, imagesId!]);

  let { seconds } = plan;
  for (let version = 1; version <= MAX_VERSIONS; version += 1) {
    const editId: string = await ctx.tx(`delegar-edicao-v${version}`, (q) =>
      delegate(q, ctx, deps, { kind: "edicao", agent: "edicao", goal: `Montar a versão ${version}`, input: { version, seconds, narration, images }, cents: PRICES.edit }));
    const [cut] = resultsOf(await ctx.waitForChildren(`edicao-v${version}`, { deadline_seconds: HOUR }), [editId]);

    await ctx.tx(`revisar-v${version}`, async (q) => {
      const problems = [cut.images.length !== plan.scenes.length && "falta imagem", !cut.narration && "falta narração", cut.seconds > DEFAULT_SECONDS && "longo demais"].filter(Boolean);
      await record(q, ctx, "estudio.versao.revisada", editId, { version, problems });
      if (problems.length > 0) throw new AutonomyError("review_failed", problems.join(", "));
    });

    // O conteúdo sai dos passos gravados toda vez que o handler roda: é ele, e não uma cópia, que se confere na hora de entregar.
    const content = { execution_id: ctx.execution.id, version, title: plan.title, seconds: cut.seconds, cut: cut.asset_id, narration: cut.narration, images: cut.images };
    const approvalId: string = await ctx.tx(`pedir-aprovacao-v${version}`, async (q) => {
      const { id, content_hash } = await requestApproval(q, { action: "video.entregar", content, requested_by: ctx.execution.agent, expires_in_seconds: APPROVAL_SECONDS, correlation_id: ctx.execution.correlation_id, ...at(deps) });
      await record(q, ctx, "estudio.aprovacao.pedida", id, { version, content_hash });
      return id;
    });
    const reply = await ctx.waitFor(`aprovacao-v${version}`, { deadline_seconds: APPROVAL_SECONDS });
    if (!reply.answered) throw new AutonomyError("approval_expired", "ninguém decidiu no prazo, e silêncio é não", "never", "not_applied");
    if (reply.value.decision === "denied") {
      if (!reply.value.note) return ctx.finishWithoutEffect({ delivered: false, reason: "approval_denied" });
      seconds = /curto/i.test(reply.value.note) ? 30 : seconds;
      continue;
    }
    return ctx.tx("entregar", (q) => deliver(q, ctx, deps, approvalId, content));
  }
  throw new AutonomyError("revision_limit_exceeded", `${MAX_VERSIONS} versões negadas`, "never", "not_applied");
};

/** Gasta a aprovação, grava a entrega e, se há outro produto vinculado, enfileira a publicação: tudo ou nada. */
async function deliver(q: Query, ctx: ExecutionContext, deps: EstudioDeps, approvalId: string, content: Json) {
  const consumed = await consumeApproval(q, { id: approvalId, action: "video.entregar", content, consumed_by: ctx.execution.id, ...at(deps) });
  if (!consumed.ok) throw new AutonomyError(`approval_${consumed.reason}`, `a aprovação não vale para este conteúdo: ${consumed.reason}`, "never", "not_applied");
  const { rows } = await q("insert into estudio.deliveries (execution_id, approval_id, content) values ($1, $2, $3) returning id", [ctx.execution.id, approvalId, content]);
  const deliveryId = rows[0].id as string;
  await record(q, ctx, "estudio.video.entregue", deliveryId, { version: content.version, seconds: content.seconds, approved_by: consumed.approval.decided_by });
  // Publicar é outra execução: o outro produto ausente ou quebrado não atrasa nem desfaz a entrega.
  const link = await activeLink(q);
  if (link) {
    await submitExecution(q, {
      kind: "publicar", agent: "distribuicao", goal: "Publicar o vídeo no produto vinculado", input: { delivery_id: deliveryId, video_id: content.cut, title: content.title, duration_seconds: content.seconds },
      max_attempts: 5, correlation_id: ctx.execution.correlation_id, causation_id: ctx.execution.id, hop: ctx.execution.hop, ...at(deps),
    });
  }
  return { delivered: true, delivery_id: deliveryId };
}

/** Gera uma mídia: reserva o preço, chama uma vez, acerta pelo gasto real. Retomar não gera de novo. */
function produce(ctx: ExecutionContext, deps: EstudioDeps, step: string, request: { kind: MediaKind } & Json): Promise<string> {
  return ctx.step(step, async ({ operation }) => {
    const org = deps.forOrganization(ctx.execution.organization_id);
    const reservation = { scope: scopeOf(ctx.execution.id), unit: UNIT, key: operation };
    const reserved = await org((q) => reserveBudget(q, { ...reservation, amount: PRICES[request.kind] }));
    if (!reserved.ok) throw new AutonomyError("budget_exceeded", `${step}: restam ${reserved.available} centavos`);
    const { outcome, effect } = await runEffect(org, {
      operation, body: request, flight_seconds: FLIGHT_SECONDS, key_ttl_seconds: deps.provider.key_ttl_seconds, ...at(deps),
      send: (attempt) => deps.provider.generate(attempt),
      check: (attempt) => deps.provider.find(attempt),
      on_applied: async (q, { receipt, resolved_by }) => {
        const job = receipt as { asset_id: string; cost: number };
        await settleBudget(q, { ...reservation, spent: job.cost });
        await record(q, ctx, "estudio.midia.gerada", job.asset_id, { kind: request.kind, cost: job.cost, resolved_by });
      },
    });
    if (outcome === "applied") return (effect.receipt as { asset_id: string }).asset_id;
    // Só devolve a reserva de quem sabidamente não gastou. Em `unknown` ela fica presa até se saber.
    if (outcome === "not_applied") await org((q) => releaseBudget(q, reservation));
    if (effect.reason === "refused") throw new AutonomyError("provider_refused", `${step}: o provedor recusou`, "never", "not_applied");
    throw new Error(`${step}: ${effect.reason ?? "chamada em curso"}`);
  });
}

/** Fecha a fatia na mesma transação do último passo: o que sobrou volta para quem delegou. */
const finish = (ctx: ExecutionContext) =>
  ctx.tx("fechar-conta", async (q) => {
    const { spent } = await closeSlice(q, { from: scopeOf(ctx.execution.parent_id!), scope: scopeOf(ctx.execution.id), unit: UNIT });
    return spent;
  });

const narrativa = (deps: EstudioDeps): Handler => async (ctx) => {
  const script = await ctx.step("roteiro", async () => (ctx.execution.input as Plan).scenes.map((scene, index) => `Cena ${index + 1}: ${scene}.`).join(" "));
  const asset = await produce(ctx, deps, "narracao", { kind: "narration", script });
  await finish(ctx);
  return asset;
};

const visuais = (deps: EstudioDeps): Handler => async (ctx) => {
  const assets: string[] = [];
  for (const [index, scene] of (ctx.execution.input as Plan).scenes.entries()) assets.push(await produce(ctx, deps, `imagem-${index + 1}`, { kind: "image", scene }));
  await finish(ctx);
  return assets;
};

const edicao = (deps: EstudioDeps): Handler => async (ctx) => {
  const { seconds, narration, images } = ctx.execution.input;
  const asset_id = await produce(ctx, deps, "montagem", { kind: "edit", seconds, narration, images });
  await finish(ctx);
  return { asset_id, seconds, narration, images };
};

const RETRYABLE = new Set(["peer_unavailable", "rate_limited", "idempotency_in_progress"]);

/** Pede a publicação ao outro produto pelo Protocol. */
const publicar = (deps: EstudioDeps): Handler => async (ctx) => {
  const org = deps.forOrganization(ctx.execution.organization_id);
  const { delivery_id, video_id, title, duration_seconds } = ctx.execution.input;
  // Parar aqui só é "nada foi feito" se nenhuma tentativa anterior ficou sem resposta.
  const giveUp = async (code: string, why: string): Promise<never> => {
    const { rows } = await org((q) => q("select 1 from autonomy.effects where operation = $1 and outcome = 'unknown'", [`${ctx.execution.id}/publicar`]));
    throw new AutonomyError(code, why, "never", rows[0] ? "unknown" : "not_applied");
  };
  const link = await org(activeLink);
  if (!link) return giveUp("link_revoked", "o vínculo não existe mais");
  const peer = peerOf(deps, link);

  const seen = await peer("desklabs_get_manifest", {});
  if (seen.httpStatus) return giveUp("unauthenticated", "o outro produto recusou a credencial");
  // Sem manifesto, o outro lado é anterior ao protocolo: uma tentativa, sem consulta e sem repetição.
  const manifest = seen.structuredContent as Json | undefined;
  const capability = manifest?.capabilities.find((one: Json) => one.kind === "action" && one.tool === PUBLISH_TOOL);
  if (manifest && !speaks(manifest.protocol.compatible, VERSION)) return giveUp("unsupported_version", `o outro produto fala ${manifest.protocol.compatible.join(", ")}`);
  if (manifest && !capability) return giveUp("capability_unavailable", `o outro produto não oferece ${PUBLISH_TOOL} a este vínculo`);

  return ctx.step("publicar", async ({ operation }) => {
    const { outcome, effect } = await runEffect(org, {
      operation, body: { video_id, title, duration_seconds }, flight_seconds: FLIGHT_SECONDS, ...at(deps),
      ...(capability?.idempotency.honored && { key_ttl_seconds: capability.idempotency.ttl_seconds }),
      ...(manifest && {
        async check({ idempotency_key }): Promise<CheckResult> {
          const { structuredContent: found } = await peer("desklabs_get_receipt", { idempotency_key });
          if (!found.found) return { found: false, absence_is_proof: found.absence_is_proof };
          return found.receipt.outcome === "applied" ? { found: true, receipt: found.receipt } : { found: false, absence_is_proof: false };
        },
      }),
      async send({ idempotency_key, body }) {
        const context = {
          protocol_version: VERSION, idempotency_key, correlation_id: ctx.execution.correlation_id, hop: ctx.execution.hop,
          ...(ctx.execution.causation_id && { causation_id: ctx.execution.causation_id }), expires_at: new Date(Date.now() + 60_000).toISOString(),
          actor: { product: "estudio", installation_id: deps.installation_id, agent: ctx.execution.agent, execution_id: ctx.execution.id },
        };
        try {
          return outcomeOf(await peer(PUBLISH_TOOL, body as Json, { meta: { [CONTEXT]: context }, headers: { "idempotency-key": idempotency_key } }));
        } catch (error) {
          if (error instanceof PeerError && !error.sent) return { outcome: "not_applied", reason: "peer_unavailable" };
          return { outcome: "unknown", reason: `outcome_unknown: ${(error as Error).message}` };
        }
      },
      on_applied: async (q, { receipt, resolved_by }) => {
        const resource = (receipt as Json).resource?.id ?? null;
        await q("update estudio.deliveries set post_id = $2 where id = $1", [delivery_id, resource]);
        await record(q, ctx, "estudio.publicacao.confirmada", delivery_id, { resource, resolved_by, receipt_id: (receipt as Json).receipt_id ?? null });
      },
    });
    if (outcome === "applied") return { published: true };
    if (outcome === "not_applied" && !RETRYABLE.has(effect.reason!)) throw new AutonomyError("peer_refused", effect.reason!, "never", "not_applied");
    throw new AutonomyError(outcome === "unknown" ? "outcome_unknown" : "peer_unavailable", effect.reason ?? "chamada em curso", "same_key", outcome);
  });
};

/** O que a resposta do outro produto prova. Resposta fora da forma não prova nada. */
function outcomeOf(result: Json): SendResult {
  if (result.httpStatus) return { outcome: "not_applied", reason: "unauthenticated" };
  const receipt = result._meta?.[RECEIPT];
  if (receipt) {
    if (violations("receipt", receipt).length > 0) return { outcome: "unknown", reason: "recibo fora da forma" };
    if (receipt.outcome === "applied") return { outcome: "applied", receipt };
    return { outcome: receipt.outcome, reason: receipt.error?.code ?? receipt.state };
  }
  const error = result._meta?.[ERROR];
  if (error) return { outcome: error.outcome === "not_applied" ? "not_applied" : "unknown", reason: String(error.code) };
  return result.isError ? { outcome: "not_applied", reason: "tool_error" } : { outcome: "applied", receipt: {} };
}

/** O outro produto contou que terminou: liga o fato ao pedido pela correlação. */
const retorno = (_deps: EstudioDeps): Handler => async (ctx) =>
  ctx.tx("registrar", async (q) => {
    const { event_id, resource_id } = ctx.execution.input;
    await q("insert into estudio.returns (event_id, correlation_id, resource_id) values ($1, $2, $3)", [event_id, ctx.execution.correlation_id, resource_id]);
    await record(q, ctx, "estudio.retorno.registrado", event_id, { resource_id });
  });

export const agentsOf = (deps: EstudioDeps): Record<string, Handler> => ({
  pedido: pedido(deps), narrativa: narrativa(deps), visuais: visuais(deps), edicao: edicao(deps), publicar: publicar(deps), retorno: retorno(deps),
});
