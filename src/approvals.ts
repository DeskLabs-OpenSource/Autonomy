import { AutonomyError, canonicalJson, contentHash, requireInteger, requireText, storableText, type Query } from "./shared.ts";

export type ApprovalState = "pending" | "approved" | "denied" | "expired" | "canceled";

export interface Approval {
  id: string;
  organization_id: string;
  action: string;
  /** JSON canônico de `{action, content}`: os bytes que `content_hash` cobre. Mostre inteiro. */
  content: string;
  content_hash: string;
  requested_by: string;
  correlation_id: string;
  state: ApprovalState;
  requested_at: Date;
  expires_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  reason: string | null;
  consumed_at: Date | null;
  consumed_by: string | null;
}

/** Acima disto uma pessoa não lê: o pedido é recusado, e nunca cortado. */
export const MAX_APPROVAL_CONTENT_CHARS = 20_000;

const OWN = "organization_id = autonomy.current_organization()";
const NOW = (index: number): string => `coalesce($${index}::timestamptz, clock_timestamp())`;

/** Pede a uma pessoa que autorize exatamente esta ação com este conteúdo. */
export async function requestApproval(
  q: Query,
  input: { action: string; content: unknown; requested_by: string; expires_in_seconds: number; correlation_id?: string; now?: Date },
): Promise<Approval> {
  const bound = { action: requireText("action", input.action), content: input.content };
  const content = canonicalJson(bound);
  if (content.length > MAX_APPROVAL_CONTENT_CHARS) {
    throw new AutonomyError("invalid_request", `approval content has ${content.length} characters, above ${MAX_APPROVAL_CONTENT_CHARS}: split the action instead of cutting it`, "after_fix");
  }
  const { rows } = await q(
    `insert into autonomy.approvals (action, content, content_hash, requested_by, correlation_id, requested_at, expires_at)
     select $1, $2, $3, $4, coalesce($5::uuid, gen_random_uuid()), t.now, t.now + make_interval(secs => $6)
       from (select ${NOW(7)} as now) t returning *`,
    [input.action, content, contentHash(bound), requireText("requested_by", input.requested_by), input.correlation_id ?? null, requireInteger("expires_in_seconds", input.expires_in_seconds, 1), input.now ?? null],
  );
  return rows[0];
}

export type Refusal = "not_found" | "pending" | "denied" | "expired" | "canceled" | "content_changed" | "already_decided" | "already_consumed";

const refusalOf = (approval: Approval | undefined): Refusal =>
  approval === undefined ? "not_found" : approval.state === "approved" ? "already_decided" : approval.state;

async function find(q: Query, id: string): Promise<Approval | undefined> {
  return (await q(`select * from autonomy.approvals where ${OWN} and id = $1`, [id])).rows[0];
}

/**
 * Grava a decisão de uma pessoa. `content_hash` é o do conteúdo que ela viu na tela. O prazo é
 * conferido no próprio ato: vencida, a decisão é recusada mesmo que nenhuma varredura tenha passado.
 * Quem pode decidir é regra do produto, conferida antes de chamar.
 */
export async function decideApproval(
  q: Query,
  input: { id: string; content_hash: string; decision: "approved" | "denied"; decided_by: string; reason?: string; now?: Date },
): Promise<{ ok: true; approval: Approval } | { ok: false; reason: Refusal }> {
  requireText("decided_by", input.decided_by);
  if (input.decision !== "approved" && input.decision !== "denied") throw new AutonomyError("invalid_request", "decision must be approved or denied", "after_fix");
  const { rows } = await q(
    `update autonomy.approvals
        set state = $3, decided_at = ${NOW(6)}, decided_by = $4, reason = $5
      where ${OWN} and id = $1 and content_hash = $2 and state = 'pending' and expires_at > ${NOW(6)}
        and ($3 = 'denied' or requested_by <> $4)
      returning *`,
    [input.id, input.content_hash, input.decision, input.decided_by, input.reason === undefined ? null : storableText(input.reason), input.now ?? null],
  );
  if (rows[0]) return { ok: true, approval: rows[0] };
  const current = await find(q, input.id);
  if (current?.state !== "pending") return { ok: false, reason: refusalOf(current) };
  if (current.content_hash !== input.content_hash) return { ok: false, reason: "content_changed" };
  if (current.requested_by === input.decided_by) throw new AutonomyError("forbidden", "who requests an approval cannot approve it");
  await expireApprovals(q, input);
  return { ok: false, reason: "expired" };
}

/**
 * Gasta a aprovação para o conteúdo que vai rodar AGORA. Só `ok: true` autoriza; qualquer outra
 * resposta é não. De duas chamadas simultâneas, uma ganha. Chame antes do efeito, de forma durável: em
 * `authorize` de `runEffect`, que é a transação da chave, ou num `ctx.tx` anterior da mesma execução.
 */
export async function consumeApproval(
  q: Query,
  input: { id: string; action: string; content: unknown; consumed_by: string; now?: Date },
): Promise<{ ok: true; approval: Approval } | { ok: false; reason: Refusal }> {
  const hash = contentHash({ action: input.action, content: input.content });
  const { rows } = await q(
    `update autonomy.approvals set consumed_at = ${NOW(4)}, consumed_by = $3
      where ${OWN} and id = $1 and content_hash = $2 and state = 'approved' and consumed_at is null and expires_at > ${NOW(4)}
      returning *`,
    [input.id, hash, requireText("consumed_by", input.consumed_by), input.now ?? null],
  );
  if (rows[0]) return { ok: true, approval: rows[0] };
  const current = await find(q, input.id);
  if (current?.state !== "approved") return { ok: false, reason: refusalOf(current) };
  if (current.consumed_at !== null) return { ok: false, reason: "already_consumed" };
  return { ok: false, reason: current.content_hash === hash ? "expired" : "content_changed" };
}

/** Desiste do pedido, ou revoga uma aprovação que ainda não foi gasta. */
export async function cancelApproval(q: Query, input: { id: string; reason: string }): Promise<Approval | null> {
  const { rows } = await q(
    `update autonomy.approvals set state = 'canceled', reason = $2
      where ${OWN} and id = $1 and (state = 'pending' or (state = 'approved' and consumed_at is null)) returning *`,
    [input.id, storableText(input.reason)],
  );
  return rows[0] ?? null;
}

/** Marca como `expired` o que ninguém decidiu a tempo, e devolve o que marcou. A trava não depende disto. */
export async function expireApprovals(q: Query, options: { now?: Date } = {}): Promise<Approval[]> {
  const { rows } = await q(`update autonomy.approvals set state = 'expired' where ${OWN} and state = 'pending' and expires_at <= ${NOW(1)} returning *`, [options.now ?? null]);
  return rows;
}

export async function listPendingApprovals(q: Query, options: { limit?: number; now?: Date } = {}): Promise<Approval[]> {
  const { rows } = await q(`select * from autonomy.approvals where ${OWN} and state = 'pending' and expires_at > ${NOW(1)} order by expires_at limit $2`, [options.now ?? null, options.limit ?? 100]);
  return rows;
}
