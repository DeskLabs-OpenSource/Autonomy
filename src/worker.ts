import {
  claimExecution,
  completeExecution,
  confirmCancel,
  deferExecution,
  failExecution,
  heartbeat,
  isTerminal,
  listChildren,
  lockTree,
  rejectExecution,
  suspendExecution,
  sweepExecutions,
  type Execution,
  type ExecutionState,
  type Lease,
} from "./executions.ts";
import { AutonomyError, messageOf, requireText, storableJson, type Query, type Transact } from "./shared.ts";

export type Answer = { answered: true; value: any } | { answered: false };
export interface ChildrenResult {
  timed_out: boolean;
  children: Pick<Execution, "id" | "agent" | "state" | "outcome" | "result" | "error">[];
}

export interface ExecutionContext {
  execution: Execution;
  /** A posse, para `spawnChild` e para as escritas do produto que quiserem conferi-la. */
  lease: Lease;
  /** Aborta quando a posse acaba ou o cancelamento é pedido. Passe adiante em toda chamada longa. */
  signal: AbortSignal;
  /**
   * Um passo com nome único. Já dado: devolve o resultado gravado, sem rodar. O processo pode morrer
   * entre o efeito e a gravação, e aí o passo roda de novo: efeito externo dentro dele usa `runEffect`,
   * com `operation` como identidade.
   */
  step<T>(name: string, fn: (info: { operation: string; signal: AbortSignal }) => Promise<T>): Promise<T>;
  /** Um passo que só escreve no banco do produto: o trabalho e a marca de feito na mesma transação. */
  tx<T>(name: string, fn: (q: Query) => Promise<T>): Promise<T>;
  /** Para em `input_required` até `provideInput` ou o prazo. Sem resposta, `answered: false`: trate como não. */
  waitFor(name: string, options: { deadline_seconds: number }): Promise<Answer>;
  /** EXPERIMENTAL. Para até todos os filhos terminarem, ou o prazo. */
  waitForChildren(name: string, options: { deadline_seconds: number }): Promise<ChildrenResult>;
  /** Devolve à fila sem gastar tentativa. */
  defer(options: { delay_seconds: number; reason: string }): Promise<never>;
  /** Recusa o trabalho, antes de qualquer efeito. */
  reject(reason: string): Promise<never>;
  /** Termina em `completed` sem ter feito o que o objetivo pedia (`not_applied`). Quem fez só devolve o valor. */
  finishWithoutEffect(result: unknown): Promise<never>;
}

/**
 * Roda do começo a cada retomada; os passos já dados devolvem o que gravaram. O valor devolvido é o
 * resultado. Lançar `AutonomyError` com `retry: "never"` encerra; outro erro tenta de novo com espera.
 */
export type Handler = (ctx: ExecutionContext) => Promise<unknown>;

export interface RunOptions {
  /** Quanto dura a reserva sem batida. A batida sai a cada terço disso. Padrão: 60. */
  lease_seconds?: number;
  now?: () => Date;
}

/** Interrompe o handler depois de a execução já ter mudado de estado. Não capture. */
class Stopped extends Error {}

/** Roda uma execução já reservada até ela terminar, esperar ou perder a posse. */
export async function runExecution(tx: Transact, execution: Execution, handler: Handler, options: RunOptions = {}): Promise<ExecutionState | "lease_lost"> {
  const lease: Lease = { id: execution.id, token: execution.lease_token! };
  const leaseSeconds = options.lease_seconds ?? 60;
  const at = (): { now?: Date } => (options.now === undefined ? {} : { now: options.now() });
  const controller = new AbortController();
  const used = new Set<string>();
  let stopped: ExecutionState | undefined;
  let canceling = false;
  let lost!: (error: AutonomyError) => void;
  const leaseGone = new Promise<never>((_resolve, reject) => (lost = reject));
  leaseGone.catch(() => undefined);

  const loseLease = (): AutonomyError => {
    const error = new AutonomyError("lease_lost", `execution ${lease.id} is no longer held by this worker`);
    controller.abort(error);
    clearInterval(timer);
    lost(error);
    return error;
  };
  const askCancel = (): AutonomyError => {
    canceling = true;
    const error = new AutonomyError("canceled", `execution ${lease.id} was asked to cancel`);
    controller.abort(error);
    return error;
  };
  const beat = async (q: Query): Promise<void> => {
    const alive = await heartbeat(q, lease, { lease_seconds: leaseSeconds, ...at() });
    if (alive === null) throw loseLease();
    if (alive.cancel_requested) throw askCancel();
  };
  const stop = async (transition: (q: Query) => Promise<Execution>): Promise<never> => {
    stopped = (await tx(transition)).state;
    throw new Stopped(`execution ${lease.id} is ${stopped}`);
  };
  const use = (name: string): void => {
    requireText("step name", name);
    if (used.has(name)) throw new AutonomyError("invalid_request", `step name ${name} was used twice in the same execution`);
    used.add(name);
  };

  const saved = async (q: Query, name: string): Promise<{ output: any } | undefined> =>
    (await q("select output from autonomy.execution_steps where execution_id = $1 and name = $2", [lease.id, name])).rows[0];

  /** Renova a posse, confere cancelamento e teto de passos, e deixa escrito que passo é este. */
  const enter = async (q: Query, name: string): Promise<{ output: any } | undefined> => {
    await beat(q);
    const done = await saved(q, name);
    if (done) return done;
    const { rows } = await q("select count(*)::int as steps from autonomy.execution_steps where execution_id = $1", [lease.id]);
    if (rows[0].steps >= execution.max_steps) throw new AutonomyError("step_limit_exceeded", `execution ${lease.id} reached ${execution.max_steps} steps`);
    await q("update autonomy.executions set next_step = $3 where id = $1 and lease_token = $2", [lease.id, lease.token, name]);
    return undefined;
  };
  /** Grava o passo com a linha da execução trancada: quem perdeu a posse não grava nem confirma nada. */
  const save = async (q: Query, name: string, output: unknown): Promise<any> => {
    const held = await q("select 1 from autonomy.executions where id = $1 and lease_token = $2 for update", [lease.id, lease.token]);
    if (!held.rows[0]) throw loseLease();
    const text = storableJson(output);
    await q("insert into autonomy.execution_steps (organization_id, execution_id, name, output) values ($1, $2, $3, $4::jsonb)", [execution.organization_id, lease.id, name, text]);
    // O mesmo valor que a retomada vai ler: quem usa o resultado não vê diferença entre as duas.
    return JSON.parse(text);
  };
  /** Uma espera: devolve o que já se sabe, ou para a execução até haver o que saber. */
  const wait = async <T>(key: string, deadline_seconds: number, known: (q: Query, timedOut: boolean) => Promise<T | undefined>): Promise<T> => {
    use(key);
    const waited = await tx(async (q): Promise<{ output: T } | { suspended: Execution }> => {
      // Trancada a árvore, nem resposta nem fim de filho chega entre a conferência e a parada.
      await lockTree(q, lease.id);
      const done = await enter(q, key);
      if (done) return done;
      // `waiting_for` igual a esta espera: foi o prazo dela que trouxe a execução de volta.
      const output = await known(q, execution.waiting_for === key);
      if (output !== undefined) return { output: await save(q, key, output) };
      return { suspended: await suspendExecution(q, lease, { waiting_for: key, deadline_seconds, ...at() }) };
    });
    if ("output" in waited) return waited.output;
    stopped = waited.suspended.state;
    throw new Stopped(`execution ${lease.id} is ${stopped}`);
  };

  const ctx: ExecutionContext = {
    execution,
    lease,
    signal: controller.signal,
    async step(name, fn) {
      use(name);
      const done = await tx((q) => enter(q, name));
      if (done) return done.output;
      const output = await fn({ operation: `${lease.id}/${name}`, signal: controller.signal });
      return tx((q) => save(q, name, output));
    },
    async tx(name, fn) {
      use(name);
      return tx(async (q) => {
        const done = await enter(q, name);
        return done ? done.output : save(q, name, await fn(q));
      });
    },
    waitFor: (name, { deadline_seconds }) => wait<Answer>(`input:${name}`, deadline_seconds, async (_q, timedOut) => (timedOut ? { answered: false } : undefined)),
    waitForChildren: (name, { deadline_seconds }) =>
      wait<ChildrenResult>(`children:${name}`, deadline_seconds, async (q, timedOut) => {
        const all = await listChildren(q, lease.id);
        const live = all.some((child) => !isTerminal(child.state));
        if (live && !timedOut) return undefined;
        return { timed_out: live, children: all.map(({ id, agent, state, outcome, result, error }) => ({ id, agent, state, outcome, result, error })) };
      }),
    defer: (input) => stop((q) => deferExecution(q, lease, { ...input, ...at() })),
    reject: (reason) => stop((q) => rejectExecution(q, lease, { reason, ...at() })),
    finishWithoutEffect: (result) => stop((q) => completeExecution(q, lease, { result, outcome: "not_applied", ...at() })),
  };

  // Uma batida que falha por causa do banco não derruba o trabalho: a próxima tenta de novo, e a posse
  // só acaba se o prazo passar. Quem confere de verdade é a escrita final.
  const timer = setInterval(() => void tx(beat).catch(() => undefined), (leaseSeconds * 1000) / 3);
  try {
    // Handler que ignora o sinal não prende o processo depois de perder a posse.
    const running = handler(ctx);
    running.catch(() => undefined);
    const result = await Promise.race([running, leaseGone]);
    if (stopped) return stopped;
    return (await tx((q) => completeExecution(q, lease, { result, ...at() }))).state;
  } catch (error) {
    if (stopped) return stopped;
    if (error instanceof AutonomyError && error.code === "lease_lost") return "lease_lost";
    try {
      const ended = canceling
        ? await tx((q) => confirmCancel(q, lease, at()))
        : await tx((q) => failExecution(q, lease, { error: messageOf(error), ...(error instanceof AutonomyError && { permanent: error.retry === "never", outcome: error.outcome }), ...at() }));
      return ended.state;
    } catch (ending) {
      if (ending instanceof AutonomyError && ending.code === "lease_lost") return "lease_lost";
      throw ending;
    }
  } finally {
    clearInterval(timer);
  }
}

export interface WorkOptions extends RunOptions {
  /** Transação que alcança todas as organizações (papel com BYPASSRLS), só para reservar e recolher. */
  system: Transact;
  /** Transação presa à organização da execução. É nela que o handler roda. */
  forOrganization: (organizationId: string) => Transact;
  handlers: Record<string, Handler>;
  /** Tempo máximo de uma tentativa, com batida e tudo. Padrão: 900. */
  max_run_seconds?: number;
}

/** Uma volta: recolhe o que ficou para trás, pega uma execução e a roda. `null`: não havia o que fazer. */
export async function workOnce(options: WorkOptions): Promise<{ execution: Execution; state: ExecutionState | "lease_lost" } | null> {
  const at = options.now === undefined ? {} : { now: options.now() };
  await options.system((q) => sweepExecutions(q, at));
  const execution = await options.system((q) =>
    claimExecution(q, { kinds: Object.keys(options.handlers), lease_seconds: options.lease_seconds ?? 60, max_run_seconds: options.max_run_seconds ?? 900, ...at }),
  );
  if (execution === null) return null;
  return { execution, state: await runExecution(options.forOrganization(execution.organization_id), execution, options.handlers[execution.kind]!, options) };
}
