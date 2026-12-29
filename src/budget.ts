import { AutonomyError, requireInteger, requireText, type Query } from "./shared.ts";

export interface Budget {
  id: string;
  scope: string;
  unit: string;
  limit: number;
  reserved: number;
  spent: number;
  /** O que ainda pode ser reservado; nunca negativo. */
  available: number;
}

export interface Reservation {
  id: string;
  key: string;
  amount: number;
  state: "reserved" | "settled" | "released";
  spent: number | null;
}

export interface BudgetRef {
  scope: string;
  unit: string;
}

const OWN = "organization_id = autonomy.current_organization()";

const toBudget = (row: any): Budget => {
  const [limit, reserved, spent] = [Number(row.limit_amount), Number(row.reserved), Number(row.spent)];
  return { id: row.id, scope: row.scope, unit: row.unit, limit, reserved, spent, available: Math.max(0, limit - reserved - spent) };
};
const toReservation = (row: any): Reservation => ({ id: row.id, key: row.key, amount: Number(row.amount), state: row.state, spent: row.spent === null ? null : Number(row.spent) });

/** Cria o limite ou muda o valor dele. O que já foi reservado e gasto fica. */
export async function setBudget(q: Query, budget: BudgetRef & { limit: number }): Promise<Budget> {
  const { rows } = await q(
    `insert into autonomy.budgets (scope, unit, limit_amount) values ($1, $2, $3)
     on conflict (organization_id, scope, unit) do update set limit_amount = excluded.limit_amount, updated_at = clock_timestamp()
     returning *`,
    [requireText("scope", budget.scope), requireText("unit", budget.unit), requireInteger("limit", budget.limit, 0)],
  );
  return toBudget(rows[0]);
}

export async function getBudget(q: Query, ref: BudgetRef): Promise<Budget | null> {
  const { rows } = await q(`select * from autonomy.budgets where ${OWN} and scope = $1 and unit = $2`, [ref.scope, ref.unit]);
  return rows[0] ? toBudget(rows[0]) : null;
}

/** Tranca a linha do limite até o fim da transação: é o que faz duas reservas simultâneas se verem. */
async function lockBudget(q: Query, ref: BudgetRef): Promise<Budget | null> {
  const { rows } = await q(`select * from autonomy.budgets where ${OWN} and scope = $1 and unit = $2 for update`, [ref.scope, ref.unit]);
  return rows[0] ? toBudget(rows[0]) : null;
}

export type ReserveResult =
  | { ok: true; reservation: Reservation; deduplicated: boolean }
  /** `not_found`: não há limite definido, e sem limite não se gasta. */
  | { ok: false; reason: "budget_exceeded" | "not_found"; available: number };

/**
 * Separa o valor ANTES do gasto. Precisa de transação aberta, e de ela ser confirmada antes do efeito.
 * A mesma `key` devolve a mesma reserva: repetir um passo não reserva outra vez.
 */
export async function reserveBudget(q: Query, input: BudgetRef & { key: string; amount: number }): Promise<ReserveResult> {
  requireText("key", input.key);
  requireInteger("amount", input.amount, 0);
  const budget = await lockBudget(q, input);
  if (budget === null) return { ok: false, reason: "not_found", available: 0 };

  const existing = await q(`select * from autonomy.budget_reservations where ${OWN} and budget_id = $1 and key = $2`, [budget.id, input.key]);
  if (existing.rows[0]) {
    const reservation = toReservation(existing.rows[0]);
    if (reservation.state !== "released") {
      if (reservation.amount !== input.amount) throw new AutonomyError("idempotency_conflict", `reservation ${input.key} already exists with amount ${reservation.amount}`);
      return { ok: true, reservation, deduplicated: true };
    }
  }
  if (input.amount > budget.available) return { ok: false, reason: "budget_exceeded", available: budget.available };

  await q("update autonomy.budgets set reserved = reserved + $2, updated_at = clock_timestamp() where id = $1", [budget.id, input.amount]);
  // Uma reserva devolvida pode ser refeita com a mesma chave: o gasto não aconteceu.
  const { rows } = await q(
    `insert into autonomy.budget_reservations (budget_id, key, amount) values ($1, $2, $3)
     on conflict (organization_id, budget_id, key) do update set state = 'reserved', amount = excluded.amount, closed_at = null returning *`,
    [budget.id, input.key, input.amount],
  );
  return { ok: true, reservation: toReservation(rows[0]), deduplicated: false };
}

async function closeReservation(q: Query, input: BudgetRef & { key: string }, state: "settled" | "released", spent: number | undefined): Promise<Budget> {
  const budget = await lockBudget(q, input);
  if (budget === null) throw new AutonomyError("not_found", `budget ${input.scope} (${input.unit}) not found`);
  const { rows } = await q(`select * from autonomy.budget_reservations where ${OWN} and budget_id = $1 and key = $2`, [budget.id, input.key]);
  if (!rows[0]) throw new AutonomyError("not_found", `reservation ${input.key} not found`);
  const reservation = toReservation(rows[0]);
  // Fechar de novo do mesmo jeito não muda nada: o processo pode ter morrido depois de gravar.
  if (reservation.state === state) return budget;
  if (reservation.state !== "reserved") throw new AutonomyError("idempotency_conflict", `reservation ${input.key} is already ${reservation.state}`);

  const actual = state === "settled" ? (spent ?? reservation.amount) : null;
  await q("update autonomy.budget_reservations set state = $2, spent = $3, closed_at = clock_timestamp() where id = $1", [reservation.id, state, actual]);
  const updated = await q("update autonomy.budgets set reserved = reserved - $2, spent = spent + $3, updated_at = clock_timestamp() where id = $1 returning *", [budget.id, reservation.amount, actual ?? 0]);
  return toBudget(updated.rows[0]);
}

/** Acerta com o gasto real, que pode ser maior que o reservado. Sem `spent`, na dúvida, gastou tudo. */
export async function settleBudget(q: Query, input: BudgetRef & { key: string; spent?: number }): Promise<Budget> {
  if (input.spent !== undefined) requireInteger("spent", input.spent, 0);
  return closeReservation(q, input, "settled", input.spent);
}

/** Devolve a reserva. Só quando se sabe que o gasto não aconteceu (`not_applied`), nunca em `unknown`. */
export async function releaseBudget(q: Query, input: BudgetRef & { key: string }): Promise<Budget> {
  return closeReservation(q, input, "released", undefined);
}

/** EXPERIMENTAL. Reserva uma parte do limite de `from` e a entrega como limite próprio de `scope`. */
export async function openSlice(q: Query, input: BudgetRef & { from: string; limit: number }): Promise<ReserveResult> {
  const reserved = await reserveBudget(q, { scope: input.from, unit: input.unit, key: `slice:${input.scope}`, amount: input.limit });
  if (reserved.ok && !reserved.deduplicated) await setBudget(q, input);
  return reserved;
}

/**
 * EXPERIMENTAL. Fecha a parte: o limite de origem recebe de volta o que não foi usado. O que ainda
 * estava reservado conta como gasto, e a parte não aceita reserva nova. Limite conhecido: acerto feito na
 * parte depois disto não chega à origem. Feche só com os gastos da parte já acertados.
 */
export async function closeSlice(q: Query, input: BudgetRef & { from: string }): Promise<Budget> {
  // A mesma ordem de `openSlice` (origem, depois parte): trancar ao contrário poderia travar as duas.
  await lockBudget(q, { scope: input.from, unit: input.unit });
  const slice = await lockBudget(q, input);
  if (slice === null) throw new AutonomyError("not_found", `budget ${input.scope} (${input.unit}) not found`);
  const used = slice.spent + slice.reserved;
  await setBudget(q, { ...input, limit: Math.min(slice.limit, used) });
  return settleBudget(q, { scope: input.from, unit: input.unit, key: `slice:${input.scope}`, spent: used });
}
