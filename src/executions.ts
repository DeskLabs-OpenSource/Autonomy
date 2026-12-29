import { AutonomyError, DEFAULT_MAX_HOP, requireHop, requireInteger, requireText, storableJson, storableText, type Outcome, type Query } from "./shared.ts";

export type ExecutionState = "submitted" | "working" | "input_required" | "completed" | "failed" | "canceled" | "rejected";

export interface Execution {
  id: string;
  organization_id: string;
  kind: string;
  agent: string;
  agent_version: string | null;
  goal: string;
  input: any;
  state: ExecutionState;
  outcome: Outcome;
  next_step: string | null;
  run_at: Date | null;
  waiting_for: string | null;
  /** Efeitos começados por `ctx.effect` e ainda sem desfecho conhecido. */
  open_effects: string[];
  result: unknown;
  error: string | null;
  needs_person: boolean;
  attempts: number;
  max_attempts: number;
  max_steps: number;
  lease_token: string | null;
  lease_expires_at: Date | null;
  run_limit_at: Date | null;
  deadline_at: Date;
  cancel_requested_at: Date | null;
  dedupe_key: string | null;
  correlation_id: string;
  causation_id: string | null;
  hop: number;
  /** A identidade de que saem as `operation` dos efeitos: o próprio id, ou o da primeira tentativa refeita. */
  operation_id: string;
  retry_of: string | null;
  root_id: string;
  parent_id: string | null;
  depth: number;
  max_depth: number;
  lineage: string[];
  budget_unit: string | null;
  budget_limit: number | null;
  budget_delegated: number;
  created_at: Date;
  updated_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

export interface PendingItem {
  id: string;
  organization_id: string;
  execution_id: string;
  reason: string;
  created_at: Date;
  resolved_at: Date | null;
  resolved_by: string | null;
  resolution: string | null;
}

/** A posse de uma execução. Toda escrita de quem trabalha nela confere o token. */
export interface Lease {
  id: string;
  token: string;
}

interface WithNow {
  now?: Date;
}

export const isTerminal = (state: ExecutionState): boolean => state === "completed" || state === "failed" || state === "canceled" || state === "rejected";

/**
 * O estado a mostrar a outro produto. Aqui `input_required` é qualquer espera; no Protocol, é só quando
 * QUEM PEDIU precisa responder. Diga em `requester_inputs` os nomes de `waitFor` que são dele: o resto
 * (pessoa da casa, filhos, nova tentativa) sai como `working`. Com aprovação pendente, mande `approval` junto.
 */
export function externalState(execution: Pick<Execution, "state" | "waiting_for" | "started_at">, requester_inputs: string[] = []): ExecutionState {
  if (execution.state === "input_required") return requester_inputs.some((name) => execution.waiting_for === `input:${name}`) ? "input_required" : "working";
  return execution.state === "submitted" && execution.started_at !== null ? "working" : execution.state;
}

const LIVE = "state in ('submitted', 'working', 'input_required')";
// Quem atravessa organizações é o papel com BYPASSRLS, sem organização na sessão. Com organização na
// sessão, qualquer papel só alcança as linhas dela.
const REACHABLE = "(autonomy.current_organization() is null or organization_id = autonomy.current_organization())";
const NOW = (index: number): string => `coalesce($${index}::timestamptz, clock_timestamp())`;
/** Espera antes de tentar de novo: 10 s, 20 s, 40 s, até 10 min. */
const BACKOFF = "make_interval(secs => least(600, 10 * power(2, attempts - 1)))";
const DAY = 24 * 60 * 60;

const toExecution = (row: any): Execution => ({
  ...row,
  budget_limit: row.budget_limit === null ? null : Number(row.budget_limit),
  budget_delegated: Number(row.budget_delegated),
});

const leaseLost = (id: string): AutonomyError => new AutonomyError("lease_lost", `execution ${id} is no longer held by this worker`);

/**
 * Uma transição de cada vez por árvore de execuções. Pai e filho se atualizam nos dois sentidos
 * (cancelar desce, terminar sobe); sem isto, dois filhos que terminam juntos não veriam um ao outro,
 * e cancelar o pai enquanto o filho termina poderia travar os dois.
 */
export async function lockTree(q: Query, id: string): Promise<void> {
  const { rows } = await q(`select root_id from autonomy.executions where id = $1 and ${REACHABLE}`, [id]);
  if (rows[0]) await q("select pg_advisory_xact_lock(hashtextextended($1::text, 0))", [rows[0].root_id]);
}
/** A mesma trava, sem esperar: `false` se outra transação a tem. */
async function tryLockTree(q: Query, id: string): Promise<boolean> {
  const { rows } = await q(`select pg_try_advisory_xact_lock(hashtextextended(root_id::text, 0)) as locked from autonomy.executions where id = $1`, [id]);
  return rows[0]?.locked === true;
}

export interface NewExecution extends WithNow {
  kind: string;
  agent: string;
  /** A versão da definição do agente, para a auditoria. Texto livre do produto. */
  agent_version?: string;
  goal: string;
  input?: unknown;
  /** O mesmo pedido com a mesma chave devolve a execução que já existe, mesmo a que falhou: veja `retryExecution`. */
  dedupe_key?: string;
  run_at?: Date;
  max_attempts?: number;
  max_steps?: number;
  /** Prazo da execução inteira, com esperas. Vencido, ela falha com pendência. Padrão: 7 dias. */
  deadline_seconds?: number;
  budget?: { unit: string; limit: number };
}

export interface RootExecution extends NewExecution {
  correlation_id?: string;
  causation_id?: string;
  hop?: number;
  max_hop?: number;
  max_depth?: number;
}

async function insertExecution(q: Query, input: NewExecution, root: { correlation_id?: string; causation_id?: string; hop?: number; max_depth?: number }, parent?: Execution): Promise<{ execution: Execution; created: boolean }> {
  const { rows } = await q(
    `insert into autonomy.executions
       (id, operation_id, agent_version, root_id, kind, agent, goal, input, dedupe_key, run_at, max_attempts, max_steps, deadline_at, correlation_id, causation_id, hop,
        budget_unit, budget_limit, parent_id, depth, max_depth, lineage, created_at, updated_at)
     select t.id, t.id, $22, coalesce($1::uuid, t.id), $2, $3, $4, $5::jsonb, $6, coalesce($7::timestamptz, t.now), $8, $9,
            least(t.now + make_interval(secs => $10), $11::timestamptz), coalesce($12::uuid, t.id), $13, $14,
            $15, $16, $17, $18, $19, $20, t.now, t.now
       from (select gen_random_uuid() as id, ${NOW(21)} as now) t
     on conflict (organization_id, dedupe_key) do nothing returning *`,
    [
      parent?.root_id ?? null,
      requireText("kind", input.kind),
      requireText("agent", input.agent),
      requireText("goal", input.goal),
      storableJson(input.input ?? {}),
      input.dedupe_key ?? null,
      input.run_at ?? null,
      requireInteger("max_attempts", input.max_attempts ?? 3, 1),
      requireInteger("max_steps", input.max_steps ?? 100, 1),
      requireInteger("deadline_seconds", input.deadline_seconds ?? 7 * DAY, 1),
      parent?.deadline_at ?? null,
      root.correlation_id ?? null,
      root.causation_id ?? null,
      root.hop ?? 0,
      input.budget?.unit ?? null,
      input.budget === undefined ? null : requireInteger("budget.limit", input.budget.limit, 0),
      parent?.id ?? null,
      parent === undefined ? 0 : parent.depth + 1,
      root.max_depth ?? 3,
      parent === undefined ? [] : [...parent.lineage, parent.agent],
      input.now ?? null,
      input.agent_version ?? null,
    ],
  );
  if (rows[0]) return { execution: toExecution(rows[0]), created: true };
  const existing = await q("select * from autonomy.executions where organization_id = autonomy.current_organization() and dedupe_key = $1", [input.dedupe_key]);
  return { execution: toExecution(existing.rows[0]), created: false };
}

/** Enfileira, na transação do fato que originou o trabalho. */
export async function submitExecution(q: Query, input: RootExecution): Promise<{ execution: Execution; created: boolean }> {
  const hop = requireHop(input.hop ?? 0, input.max_hop ?? DEFAULT_MAX_HOP);
  return insertExecution(q, input, { ...input, hop });
}

export async function getExecution(q: Query, id: string): Promise<Execution | null> {
  const { rows } = await q(`select * from autonomy.executions where id = $1 and ${REACHABLE}`, [id]);
  return rows[0] ? toExecution(rows[0]) : null;
}

/**
 * Pega a execução pronta mais antiga e conta a tentativa já aqui, para que a morte do processo também
 * conte. A que esperava uma pessoa volta sozinha quando o prazo da espera vence.
 */
export async function claimExecution(q: Query, options: { kinds: string[]; lease_seconds: number; max_run_seconds: number } & WithNow): Promise<Execution | null> {
  const { rows } = await q(
    `update autonomy.executions e
        set state = 'working', outcome = 'unknown', attempts = attempts + 1, lease_token = gen_random_uuid(),
            run_limit_at = least(t.now + make_interval(secs => $3), deadline_at),
            lease_expires_at = least(t.now + make_interval(secs => $2), t.now + make_interval(secs => $3), deadline_at),
            started_at = coalesce(started_at, t.now), updated_at = t.now
       from (select ${NOW(4)} as now) t
      where e.id = (
        select id from autonomy.executions
         where state in ('submitted', 'input_required') and run_at <= ${NOW(4)} and deadline_at > ${NOW(4)} and kind = any($1::text[]) and ${REACHABLE}
         order by run_at, created_at limit 1 for update skip locked)
      returning e.*`,
    [options.kinds, requireInteger("lease_seconds", options.lease_seconds, 1), requireInteger("max_run_seconds", options.max_run_seconds, 1), options.now ?? null],
  );
  return rows[0] ? toExecution(rows[0]) : null;
}

/** A batida. `null`: a posse acabou (outro pegou, ou o tempo máximo passou), e quem trabalha deve parar. */
export async function heartbeat(q: Query, lease: Lease, options: { lease_seconds: number } & WithNow): Promise<{ cancel_requested: boolean } | null> {
  const { rows } = await q(
    `update autonomy.executions
        set lease_expires_at = least(${NOW(4)} + make_interval(secs => $3), run_limit_at), updated_at = ${NOW(4)}
      where id = $1 and lease_token = $2 and run_limit_at > ${NOW(4)}
      returning cancel_requested_at`,
    [lease.id, lease.token, options.lease_seconds, options.now ?? null],
  );
  return rows[0] ? { cancel_requested: rows[0].cancel_requested_at !== null } : null;
}

async function transition(q: Query, lease: Lease, set: string, params: unknown[], now: Date | undefined): Promise<Execution> {
  await lockTree(q, lease.id);
  const { rows } = await q(`update autonomy.executions set updated_at = ${NOW(3)}, ${set} where id = $1 and lease_token = $2 returning *`, [lease.id, lease.token, now ?? null, ...params]);
  if (!rows[0]) throw leaseLost(lease.id);
  return toExecution(rows[0]);
}

export function completeExecution(q: Query, lease: Lease, input: { result?: unknown; outcome?: "applied" | "not_applied" } & WithNow = {}): Promise<Execution> {
  return transition(q, lease, "state = 'completed', result = $4::jsonb, outcome = $5, error = null", [storableJson(input.result), input.outcome ?? "applied"], input.now);
}

/**
 * A tentativa falhou. Com saldo, volta para a fila com espera; sem saldo ou com `permanent`, termina em
 * `failed` com pendência. O desfecho no mundo fica `unknown`, a não ser que quem chama saiba.
 */
export function failExecution(q: Query, lease: Lease, input: { error: string; permanent?: boolean; outcome?: Outcome } & WithNow): Promise<Execution> {
  return transition(
    q,
    lease,
    `state = case when $5 or attempts >= max_attempts then 'failed' else 'submitted' end, error = $4, outcome = $6, run_at = ${NOW(3)} + ${BACKOFF}`,
    [storableText(input.error), input.permanent ?? false, input.outcome ?? "unknown"],
    input.now,
  );
}

/** Quando voltar: daqui a tantos segundos, ou num instante. */
export type Delay = { delay_seconds: number } | { until: Date };

/** Ainda não dá para trabalhar (fora do horário, sem saldo no provedor). Não é falha e não gasta tentativa. */
export function deferExecution(q: Query, lease: Lease, input: { reason: string } & Delay & WithNow): Promise<Execution> {
  return transition(
    q,
    lease,
    `state = 'submitted', attempts = greatest(attempts - 1, 0), error = $4, run_at = coalesce($6::timestamptz, ${NOW(3)} + make_interval(secs => $5))`,
    [storableText(input.reason), "until" in input ? 0 : requireInteger("delay_seconds", input.delay_seconds, 1), "until" in input ? input.until : null],
    input.now,
  );
}

/** Para à espera de alguém. `run_at` vira o prazo: vencido, a execução volta sozinha para a fila. Não gasta tentativa. */
export function suspendExecution(q: Query, lease: Lease, input: { waiting_for: string; deadline_seconds: number } & WithNow): Promise<Execution> {
  return transition(
    q,
    lease,
    `state = 'input_required', waiting_for = $4, attempts = greatest(attempts - 1, 0), run_at = ${NOW(3)} + make_interval(secs => $5)`,
    [requireText("waiting_for", input.waiting_for), requireInteger("deadline_seconds", input.deadline_seconds, 1)],
    input.now,
  );
}

/** Recusa o trabalho antes de qualquer efeito. Não é falha: não abre pendência. */
export function rejectExecution(q: Query, lease: Lease, input: { reason: string } & WithNow): Promise<Execution> {
  return transition(q, lease, "state = 'rejected', outcome = 'not_applied', error = $4", [storableText(input.reason)], input.now);
}

/**
 * Quem trabalhava parou: viu o pedido de cancelamento, ou uma regra encerrou (aprovação vencida, teto).
 * Com `needs_person`, abre pendência na mesma transação: ninguém decidiu aquele fim.
 */
export function confirmCancel(q: Query, lease: Lease, input: { outcome?: Outcome; reason?: string; needs_person?: boolean } & WithNow = {}): Promise<Execution> {
  return transition(
    q,
    lease,
    "state = 'canceled', outcome = $4, error = coalesce($5, error), needs_person = $6",
    [input.outcome ?? "unknown", input.reason === undefined ? null : storableText(input.reason), input.needs_person ?? false],
    input.now,
  );
}

/**
 * Pede o cancelamento da execução e de tudo o que ela delegou. O que não está rodando termina agora; o
 * que está rodando recebe o pedido na próxima batida ou no próximo passo. `null`: não existe ou já acabou.
 */
export async function cancelExecution(q: Query, id: string, options: WithNow = {}): Promise<Execution | null> {
  await lockTree(q, id);
  const request = `set cancel_requested_at = coalesce(cancel_requested_at, ${NOW(2)}), updated_at = ${NOW(2)}, state = case when state = 'working' then 'working' else 'canceled' end`;
  const target = await q(`update autonomy.executions ${request} where id = $1 and ${LIVE} and ${REACHABLE} returning *`, [id, options.now ?? null]);
  if (!target.rows[0]) return null;
  // Por um pai que está rodando, os netos só saberiam quando ele parasse: aqui o pedido desce de uma vez.
  await q(
    `with recursive tree as (
       select id from autonomy.executions where parent_id = $1
       union all select c.id from autonomy.executions c join tree on c.parent_id = tree.id)
     update autonomy.executions ${request} where id in (select id from tree) and ${LIVE} and cancel_requested_at is null`,
    [id, options.now ?? null],
  );
  return toExecution(target.rows[0]);
}

/**
 * Recolhe o que ficou para trás: reserva vencida volta para a fila (ou falha, sem saldo), e o que passou
 * do prazo falha. Rode sempre, e não só na partida do processo. O que outra transação tem trancado fica
 * para a volta seguinte: uma conexão pendurada não pode parar a fila das outras organizações.
 */
export async function sweepExecutions(q: Query, options: { limit?: number } & WithNow = {}): Promise<Execution[]> {
  const now = options.now ?? null;
  // ponytail: lê todos os ids vencidos; se um dia forem dezenas de milhares de uma vez, pagine por updated_at.
  const overdue = `((state = 'working' and lease_expires_at <= ${NOW(1)}) or (state in ('submitted', 'input_required') and deadline_at <= ${NOW(1)})) and ${REACHABLE}`;
  const candidates = await q(`select id from autonomy.executions where ${overdue} order by updated_at`, [now]);
  const swept: Execution[] = [];
  for (const { id } of candidates.rows) {
    if (swept.length >= (options.limit ?? 50)) break;
    if (!(await tryLockTree(q, id))) continue;
    // A condição é conferida de novo: entre a leitura e a trava, outra varredura pode ter passado.
    const { rows } = await q(
      `update autonomy.executions
          set state = case when cancel_requested_at is not null then 'canceled'
                           when deadline_at <= ${NOW(1)} or attempts >= max_attempts then 'failed'
                           else 'submitted' end,
              error = case when deadline_at <= ${NOW(1)} then 'deadline exceeded' else 'worker stopped answering at step ' || next_step end,
              run_at = ${NOW(1)} + case when attempts > 0 then ${BACKOFF} else interval '0' end, updated_at = ${NOW(1)}
        where id = (select id from autonomy.executions where id = $2 and ${overdue} for update skip locked) returning *`,
      [now, id],
    );
    if (rows[0]) swept.push(toExecution(rows[0]));
  }
  return swept;
}

/** Quando o laço precisa acordar de novo; `null` se não há nada vivo. */
export async function nextWakeAt(q: Query): Promise<Date | null> {
  const { rows } = await q(`select min(least(case when state = 'working' then lease_expires_at else run_at end, deadline_at)) as at from autonomy.executions where ${LIVE} and ${REACHABLE}`);
  return rows[0]?.at ?? null;
}

/**
 * Entrega a resposta que uma execução espera, com o nome dado em `waitFor`. Chegou antes de a espera
 * começar: fica guardada. Chegou depois do prazo, ou de novo: `false`, e nada muda.
 */
export async function provideInput(q: Query, input: { execution_id: string; name: string; value: unknown } & WithNow): Promise<boolean> {
  const key = `input:${requireText("name", input.name)}`;
  await lockTree(q, input.execution_id);
  const { rows } = await q(
    `insert into autonomy.execution_steps (organization_id, execution_id, name, output)
     select organization_id, id, $2, $3::jsonb from autonomy.executions
      where id = $1 and ${REACHABLE} and ${LIVE} and cancel_requested_at is null
        and (waiting_for is distinct from $2 or (state = 'input_required' and run_at > ${NOW(4)}))
     on conflict (execution_id, name) do nothing returning execution_id`,
    [input.execution_id, key, storableJson({ answered: true, value: input.value ?? null }), input.now ?? null],
  );
  if (!rows[0]) return false;
  await q(`update autonomy.executions set state = 'submitted', run_at = ${NOW(3)}, updated_at = ${NOW(3)} where id = $1 and state = 'input_required' and waiting_for = $2`, [input.execution_id, key, input.now ?? null]);
  return true;
}

/**
 * EXPERIMENTAL. Delega uma parte a outro agente. Recusa além da profundidade máxima, para um agente que
 * já está na linha de quem delega (ciclo), e acima do que sobra do orçamento do pai. Só quem tem a posse
 * do pai delega, e a transação precisa ser a do passo.
 */
export async function spawnChild(q: Query, lease: Lease, input: NewExecution): Promise<Execution> {
  await lockTree(q, lease.id);
  const locked = await q("select * from autonomy.executions where id = $1 and lease_token = $2 for update", [lease.id, lease.token]);
  if (!locked.rows[0]) throw leaseLost(lease.id);
  const parent = toExecution(locked.rows[0]);
  if (parent.cancel_requested_at !== null) throw new AutonomyError("canceled", `execution ${parent.id} was asked to cancel`);
  if (parent.depth + 1 > parent.max_depth) throw new AutonomyError("depth_exceeded", `delegation deeper than ${parent.max_depth}`);
  if (input.agent === parent.agent || parent.lineage.includes(input.agent)) {
    throw new AutonomyError("cycle_detected", `agent ${input.agent} is already in the chain ${[...parent.lineage, parent.agent].join(" > ")}`);
  }
  if (parent.budget_limit !== null) {
    if (input.budget === undefined || input.budget.unit !== parent.budget_unit) throw new AutonomyError("invalid_request", `a child of a budgeted execution needs a slice in ${parent.budget_unit}`);
    const left = parent.budget_limit - parent.budget_delegated;
    if (input.budget.limit > left) throw new AutonomyError("budget_exceeded", `slice of ${input.budget.limit} is above the ${left} left`);
    await q("update autonomy.executions set budget_delegated = budget_delegated + $2 where id = $1", [parent.id, input.budget.limit]);
  }
  const { execution, created } = await insertExecution(q, input, { correlation_id: parent.correlation_id, causation_id: parent.id, hop: parent.hop, max_depth: parent.max_depth }, parent);
  if (!created) throw new AutonomyError("idempotency_conflict", `dedupe_key ${input.dedupe_key} already belongs to execution ${execution.id}`);
  return execution;
}

export async function listChildren(q: Query, parentId: string): Promise<Execution[]> {
  const { rows } = await q(`select * from autonomy.executions where parent_id = $1 and ${REACHABLE} order by created_at, id`, [parentId]);
  return rows.map(toExecution);
}

export async function listPendingItems(q: Query, options: { limit?: number } = {}): Promise<PendingItem[]> {
  const { rows } = await q(`select * from autonomy.pending_items where resolved_at is null and ${REACHABLE} order by created_at limit $1`, [options.limit ?? 100]);
  return rows;
}

export async function resolvePendingItem(q: Query, input: { id: string; by: string; resolution: string } & WithNow): Promise<PendingItem | null> {
  const { rows } = await q(
    `update autonomy.pending_items set resolved_at = ${NOW(4)}, resolved_by = $2, resolution = $3 where id = $1 and resolved_at is null and ${REACHABLE} returning *`,
    [input.id, requireText("by", input.by), storableText(input.resolution), input.now ?? null],
  );
  return rows[0] ?? null;
}

/**
 * Refaz uma execução que falhou, ou que uma regra encerrou com pendência (`needs_person`), depois de alguém ver
 * a causa. É uma execução nova, porque estado final não muda, mas continua a antiga: copia os passos já dados e
 * mantém a identidade dos efeitos, então o que foi aplicado não sai de novo. A espera que venceu sem resposta e
 * o efeito de `ctx.effect` que foi recusado (`not_applied`) não são copiados: são refeitos. Resolve a pendência
 * com quem autorizou. Pedir de novo devolve a mesma. Não serve a quem delegou nem a quem foi delegado.
 */
export async function retryExecution(q: Query, input: { id: string; by: string; agent_version?: string } & WithNow): Promise<{ execution: Execution; created: boolean }> {
  requireText("by", input.by);
  const ended = await getExecution(q, input.id);
  if (ended === null) throw new AutonomyError("not_found", `execution ${input.id} not found`);
  if (ended.state !== "failed" && !(ended.state === "canceled" && ended.needs_person)) throw new AutonomyError("invalid_request", `execution ${input.id} is ${ended.state}, and only one that failed or was canceled with needs_person can be retried`);
  if (ended.parent_id !== null || (await listChildren(q, input.id)).length > 0) throw new AutonomyError("invalid_request", "an execution that took part in a delegation cannot be retried: submit a new one");
  const { rows } = await q(
    `insert into autonomy.executions
       (id, root_id, operation_id, retry_of, organization_id, kind, agent, agent_version, goal, input, open_effects, run_at, max_attempts, max_steps, deadline_at,
        correlation_id, causation_id, hop, max_depth, budget_unit, budget_limit, created_at, updated_at)
     select t.id, t.id, e.operation_id, e.id, e.organization_id, e.kind, e.agent, coalesce($2, e.agent_version), e.goal, e.input, e.open_effects, t.now, e.max_attempts, e.max_steps,
            t.now + (e.deadline_at - e.created_at), e.correlation_id, e.id, e.hop, e.max_depth, e.budget_unit, e.budget_limit, t.now, t.now
       from autonomy.executions e, (select gen_random_uuid() as id, ${NOW(3)} as now) t where e.id = $1
     on conflict (organization_id, retry_of) do nothing returning *`,
    [input.id, input.agent_version ?? null, input.now ?? null],
  );
  if (!rows[0]) return { execution: toExecution((await q("select * from autonomy.executions where retry_of = $1", [input.id])).rows[0]), created: false };
  const execution = toExecution(rows[0]);
  await q(
    `insert into autonomy.execution_steps (organization_id, execution_id, name, output, created_at)
     select organization_id, $2, name, output, created_at from autonomy.execution_steps where execution_id = $1 and not (name like 'input:%' and output->>'answered' = 'false')
        and not (name like 'effect:%' and output->>'outcome' = 'not_applied')`,
    [input.id, execution.id],
  );
  await q(`update autonomy.pending_items set resolved_at = ${NOW(4)}, resolved_by = $2, resolution = $3 where execution_id = $1 and resolved_at is null`, [input.id, input.by, `retried as ${execution.id}`, input.now ?? null]);
  return { execution, created: true };
}
