import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import {
  cancelExecution,
  claimExecution,
  completeExecution,
  deferExecution,
  externalState,
  failExecution,
  getExecution,
  heartbeat,
  listPendingItems,
  lockTree,
  nextWakeAt,
  provideInput,
  resolvePendingItem,
  retryExecution,
  spawnChild,
  submitExecution,
  suspendExecution,
  sweepExecutions,
  type Execution,
  type RootExecution,
} from "../src/executions.ts";
import { AutonomyError, type Query, type Transact } from "../src/shared.ts";
import { workOnce, type Handler, type WorkOptions } from "../src/worker.ts";
import { createTestDb, newOrganization, seconds, untilBlocked, type TestDb } from "./db.ts";

let db: TestDb;
let organization: string;
let org: Transact;
before(async () => {
  db = await createTestDb(["executions"]);
});
beforeEach(async () => {
  await db.admin("truncate autonomy.executions cascade");
  organization = newOrganization();
  org = db.forOrganization(organization);
});
after(() => db.close());

const T0 = new Date("2026-12-29T12:00:00Z");
const submit = async (input: Partial<RootExecution> = {}): Promise<Execution> =>
  (await org((q) => submitExecution(q, { kind: "video", agent: "produtor", goal: "vídeo de lançamento", now: T0, ...input }))).execution;
const claim = (now = T0, kinds = ["video"]) => db.system((q) => claimExecution(q, { kinds, lease_seconds: 60, max_run_seconds: 300, now }));
const leaseOf = (execution: Execution | null) => ({ id: execution!.id, token: execution!.lease_token! });
const get = async (id: string): Promise<Execution> => (await org((q) => getExecution(q, id)))!;
const work = (handlers: Record<string, Handler>, options: Partial<WorkOptions> = {}) => workOnce({ system: db.system, forOrganization: db.forOrganization, handlers, ...options });

test("uma execução é de um trabalhador só, com quinze tentando", async () => {
  await Promise.all([submit(), submit(), submit()]);
  const claimed = (await Promise.all(Array.from({ length: 15 }, () => claim()))).filter((execution) => execution !== null);
  assert.equal(claimed.length, 3);
  assert.equal(new Set(claimed.map((execution) => execution.id)).size, 3);
  assert.deepEqual(claimed.map((execution) => [execution.state, execution.attempts, execution.outcome]), Array(3).fill(["working", 1, "unknown"]));
});

test("o mesmo pedido com a mesma chave é uma execução", async () => {
  const input = { kind: "video", agent: "a", goal: "g", dedupe_key: "evento-1" };
  const results = await Promise.all(Array.from({ length: 6 }, () => org((q) => submitExecution(q, input))));
  assert.equal(results.filter((result) => result.created).length, 1);
  assert.equal(new Set(results.map((result) => result.execution.id)).size, 1);
});

test("reserva vencida volta para a fila, e quem a perdeu não grava mais nada", async () => {
  await submit();
  const first = await claim();
  assert.equal((await db.system((q) => sweepExecutions(q, { now: seconds(T0, 59) }))).length, 0);
  const [swept] = await db.system((q) => sweepExecutions(q, { now: seconds(T0, 60) }));
  assert.deepEqual([swept?.state, swept?.error], ["submitted", "worker stopped answering at step start"]);
  const second = await claim(seconds(T0, 70));
  assert.equal(second?.attempts, 2);
  await assert.rejects(org((q) => completeExecution(q, leaseOf(first))), { code: "lease_lost" });
  await assert.rejects(org((q) => failExecution(q, leaseOf(first), { error: "x" })), { code: "lease_lost" });
  assert.equal(await org((q) => heartbeat(q, leaseOf(first), { lease_seconds: 60, now: seconds(T0, 71) })), null);
  assert.equal((await org((q) => completeExecution(q, leaseOf(second)))).state, "completed");
});

/** Uma transação aberta sobre uma execução de reserva vencida: a fila das outras organizações anda? */
async function hangs(hold: (q: Query, id: string) => Promise<unknown>): Promise<void> {
  await submit();
  const lease = leaseOf(await claim());
  let release = (): void => undefined;
  let ready = (): void => undefined;
  const held = new Promise<void>((resolve) => (ready = resolve));
  const holding = org(async (q) => {
    await hold(q, lease.id);
    await new Promise<void>((resolve) => ((release = resolve), ready()));
  });
  await held;
  const other = db.forOrganization(newOrganization());
  await other((q) => submitExecution(q, { kind: "outro", agent: "a", goal: "g", now: T0 }));
  const worked = work({ outro: async () => 1 }, { now: () => seconds(T0, 61) });
  const first = await Promise.race([worked, untilBlocked(db)]);
  release();
  await Promise.all([holding, worked]);
  assert.equal(typeof first === "string" ? first : first?.state, "completed");
  assert.deepEqual((await db.system((q) => sweepExecutions(q, { now: seconds(T0, 61) }))).map((one) => one.id), [lease.id], "solta, ela é recolhida");
}
test("uma transação pendurada com a árvore trancada não para a fila de outra organização", () => hangs(lockTree));
test("uma conexão presa numa linha não para a fila de outra organização", () => hangs((q, id) => q("update autonomy.executions set updated_at = updated_at where id = $1", [id])));

test("a batida segura a reserva, até o tempo máximo da tentativa", async () => {
  await submit();
  const lease = leaseOf(await claim());
  for (const at of [50, 100, 150, 200, 250, 290]) assert.ok(await org((q) => heartbeat(q, lease, { lease_seconds: 60, now: seconds(T0, at) })));
  assert.deepEqual((await get(lease.id)).lease_expires_at, seconds(T0, 300));
  assert.equal(await org((q) => heartbeat(q, lease, { lease_seconds: 60, now: seconds(T0, 300) })), null);
});

test("quem derruba o processo toda vez também esgota as tentativas, com pendência na mesma transação", async () => {
  const { id } = await submit({ max_attempts: 2 });
  let now = T0;
  for (const attempt of [1, 2]) {
    assert.equal((await claim(now))?.attempts, attempt);
    now = seconds(now, 60);
    await assert.rejects(db.system(async (q) => {
      await sweepExecutions(q, { now });
      throw new Error("desfeito");
    }));
    assert.equal((await org((q) => listPendingItems(q))).length, 0);
    await db.system((q) => sweepExecutions(q, { now }));
    now = seconds(now, 600);
  }
  assert.deepEqual(await get(id).then((execution) => [execution.state, execution.outcome]), ["failed", "unknown"]);
  const [item] = await org((q) => listPendingItems(q));
  assert.deepEqual([item?.execution_id, item?.reason], [id, "worker stopped answering at step start"]);
  await org((q) => resolvePendingItem(q, { id: item!.id, by: "pessoa:1", resolution: "refeito à mão" }));
  assert.equal((await org((q) => listPendingItems(q))).length, 0);
});

test("falha com saldo espera e tenta de novo; sem saldo termina com pendência", async () => {
  await submit({ max_attempts: 2 });
  const first = await org((q) => claim().then((execution) => failExecution(q, leaseOf(execution), { error: "caiu", now: T0 })));
  assert.deepEqual([first.state, first.run_at], ["submitted", seconds(T0, 10)]);
  assert.equal(await claim(seconds(T0, 9)), null);
  const second = await claim(seconds(T0, 10));
  assert.equal((await org((q) => failExecution(q, leaseOf(second), { error: "caiu de novo", now: T0 }))).state, "failed");
  assert.deepEqual((await org((q) => listPendingItems(q))).map((item) => item.reason), ["caiu de novo"]);
});

test("adiar não gasta tentativa", async () => {
  await submit({ max_attempts: 1 });
  let now = T0;
  for (let i = 0; i < 4; i += 1) {
    const claimed = await claim(now);
    assert.equal(claimed?.attempts, 1);
    assert.equal((await org((q) => deferExecution(q, leaseOf(claimed), { delay_seconds: 30, reason: "fora do horário", now }))).state, "submitted");
    now = seconds(now, 30);
  }
  assert.ok(await claim(now));
});

test("prazo da execução inteira: vencido, falha com pendência mesmo sem ninguém rodando", async () => {
  await submit({ deadline_seconds: 100, run_at: seconds(T0, 90) });
  assert.deepEqual(await db.system((q) => nextWakeAt(q)), seconds(T0, 90));
  assert.equal(await claim(seconds(T0, 100)), null);
  await db.system((q) => sweepExecutions(q, { now: seconds(T0, 100) }));
  assert.deepEqual((await org((q) => listPendingItems(q))).map((item) => item.reason), ["deadline exceeded"]);
});

test("estado final não muda, e execução viva sem próximo passo não existe", async () => {
  await submit();
  const lease = leaseOf(await claim());
  await org((q) => completeExecution(q, lease, { result: { url: "x" } }));
  await assert.rejects(org((q) => q("update autonomy.executions set state = 'submitted' where id = $1", [lease.id])), { code: "55000" });
  await submit();
  for (const set of ["next_step = null", "run_at = null", "state = 'input_required'", "state = 'working'"]) {
    await assert.rejects(org((q) => q(`update autonomy.executions set ${set} where state = 'submitted'`)), { code: "23514" }, set);
  }
});

test("a retomada continua do passo em que parou", async () => {
  await submit({ now: new Date() });
  const ran: string[] = [];
  const handler: Handler = async (ctx) => {
    const script = await ctx.step("roteiro", async () => (ran.push("roteiro"), { cenas: 2 }));
    const scene = await ctx.step("cena", async () => {
      ran.push("cena");
      if (ctx.execution.attempts === 1) throw new Error("render caiu");
      return script.cenas;
    });
    return { scene };
  };
  assert.equal((await work({ video: handler }))?.state, "submitted");
  assert.equal((await work({ video: handler }, { now: () => seconds(new Date(), 11) }))?.state, "completed");
  assert.deepEqual(ran, ["roteiro", "cena", "cena"]);
});

test("trabalhador morto com SIGKILL: outro retoma sem refazer o passo pronto", async () => {
  const { id } = await submit({ now: new Date() });
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./fixtures/die-in-execution.ts", import.meta.url)), db.url("system"), db.url("app")], { encoding: "utf8" });
  assert.equal(child.signal, "SIGKILL", child.stderr);
  assert.deepEqual(await get(id).then((execution) => [execution.state, execution.next_step]), ["working", "cena"]);
  const ran: string[] = [];
  const handler: Handler = async (ctx) => {
    const script = await ctx.step("roteiro", async () => (ran.push("roteiro"), "refeito"));
    await ctx.step("cena", async () => ran.push("cena"));
    return script;
  };
  const later = () => seconds(new Date(), 30);
  assert.equal(await work({ video: handler }, { now: later }), null);
  assert.equal((await work({ video: handler }, { now: () => seconds(new Date(), 60) }))?.state, "completed");
  assert.deepEqual(ran, ["cena"]);
  assert.equal((await get(id)).result, "feito pelo que morreu");
});

test("quem perdeu a posse não grava passo nem escreve no banco do produto", async () => {
  const steal = (id: string) => db.admin("update autonomy.executions set lease_token = gen_random_uuid() where id = $1", [id]);
  const { id } = await submit({ now: new Date() });
  assert.equal((await work({ video: (ctx) => ctx.step("fora", () => steal(id)) }))?.state, "lease_lost");
  assert.equal((await get(id)).state, "working");

  const second = await submit({ now: new Date() });
  const result = await work({
    video: async (ctx) => {
      await steal(second.id);
      await ctx.tx("banco", (q) => submitExecution(q, { kind: "outro", agent: "x", goal: "não pode existir" }));
    },
  });
  assert.equal(result?.state, "lease_lost");
  assert.equal((await db.admin("select (select count(*) from autonomy.execution_steps) + (select count(*) from autonomy.executions where kind = 'outro') as n")).rows[0].n, "0");
});

test("o passo de banco desfeito não deixa marca de feito", async () => {
  const { id } = await submit({ now: new Date() });
  const handler: Handler = async (ctx) =>
    ctx.tx("banco", async (q) => {
      await submitExecution(q, { kind: "outro", agent: "x", goal: "g", dedupe_key: "uma vez" });
      if (ctx.execution.attempts === 1) throw new Error("caiu");
      return "ok";
    });
  assert.equal((await work({ video: handler }))?.state, "submitted");
  assert.equal((await db.admin("select count(*)::int as n from autonomy.executions where kind = 'outro'")).rows[0].n, 0);
  assert.equal((await work({ video: handler }, { now: () => seconds(new Date(), 11) }))?.state, "completed");
  assert.equal((await get(id)).result, "ok");
});

test("esperar uma pessoa para em input_required, e a resposta retoma", async () => {
  const { id } = await submit({ now: new Date(), max_attempts: 1 });
  const handler: Handler = async (ctx) => ctx.waitFor("orcamento", { deadline_seconds: 3600 });
  assert.equal((await work({ video: handler }))?.state, "input_required");
  assert.equal(await work({ video: handler }), null);
  assert.equal(await org((q) => provideInput(q, { execution_id: id, name: "outra", value: 1 })), true);
  assert.equal((await get(id)).state, "input_required");
  assert.equal(await org((q) => provideInput(q, { execution_id: id, name: "orcamento", value: { decision: "approved" } })), true);
  assert.equal(await org((q) => provideInput(q, { execution_id: id, name: "orcamento", value: { decision: "denied" } })), false);
  assert.equal((await work({ video: handler }))?.state, "completed");
  assert.deepEqual((await get(id)).result, { answered: true, value: { decision: "approved" } });
});

test("resposta que chega antes da espera não se perde", async () => {
  const { id } = await submit({ now: new Date() });
  const handler: Handler = async (ctx) => {
    await org((q) => provideInput(q, { execution_id: id, name: "ok", value: "sim" }));
    return ctx.waitFor("ok", { deadline_seconds: 3600 });
  };
  assert.equal((await work({ video: handler }))?.state, "completed");
});

test("sem resposta até o prazo, a execução volta sozinha com answered false, e a resposta tardia não vale", async () => {
  const { id } = await submit({ now: new Date() });
  const handler: Handler = async (ctx) => ctx.waitFor("ok", { deadline_seconds: 60 });
  await work({ video: handler });
  const late = seconds(new Date(), 61);
  assert.equal(await org((q) => provideInput(q, { execution_id: id, name: "ok", value: "sim", now: late })), false);
  assert.equal((await work({ video: handler }, { now: () => late }))?.state, "completed");
  assert.deepEqual((await get(id)).result, { answered: false });
});

test("cancelar alcança quem está rodando pelo sinal, e ele para", async () => {
  const { id } = await submit({ now: new Date() });
  const running = work({
    video: async (ctx) => ctx.step("longo", ({ signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)))),
  }, { lease_seconds: 1 });
  await sleep(200);
  assert.equal((await org((q) => cancelExecution(q, id)))?.state, "working");
  assert.equal((await running)?.state, "canceled");
  assert.equal((await org((q) => listPendingItems(q))).length, 0);
  assert.equal(await org((q) => cancelExecution(q, id)), null);
});

test("cancelado não volta para a fila por falha, adiamento nem reserva vencida", async () => {
  const ends: ((q: Query, execution: Execution) => Promise<unknown>)[] = [
    (q, execution) => failExecution(q, leaseOf(execution), { error: "x" }),
    (q, execution) => deferExecution(q, leaseOf(execution), { delay_seconds: 1, reason: "x" }),
    (q) => sweepExecutions(q, { now: seconds(T0, 61) }),
  ];
  for (const end of ends) {
    const { id } = await submit();
    const claimed = await claim();
    await org((q) => cancelExecution(q, id));
    await org((q) => end(q, claimed!));
    assert.equal((await get(id)).state, "canceled");
  }
});

test("handler travado que ignora o sinal não prende o trabalhador", { timeout: 6000 }, async () => {
  await submit({ now: new Date() });
  const started = Date.now();
  const result = await work({ video: () => new Promise(() => undefined) }, { lease_seconds: 1, max_run_seconds: 1 });
  assert.equal(result?.state, "lease_lost");
  assert.ok(Date.now() - started < 5000);
});

test("erro definitivo não tenta de novo; nome de passo repetido e teto de passos param", async () => {
  const cases: [string, Handler, Partial<RootExecution>][] = [
    ["sem saída", async () => { throw new AutonomyError("forbidden", "sem saída"); }, {}],
    ["execution", async (ctx) => { for (let i = 0; ; i += 1) await ctx.step(`p${i}`, async () => i); }, { max_steps: 5 }],
  ];
  for (const [message, handler, input] of cases) {
    const { id } = await submit({ now: new Date(), ...input });
    assert.equal((await work({ video: handler }))?.state, "failed");
    assert.match((await get(id)).error!, new RegExp(message));
  }
  await submit({ now: new Date() });
  await work({ video: async (ctx) => { await ctx.step("a", async () => 1); await assert.rejects(ctx.step("a", async () => 2), { code: "invalid_request" }); } });
});

test("passo que devolve texto cortado no meio de um emoji é guardado", async () => {
  const { id } = await submit({ now: new Date() });
  assert.equal((await work({ video: (ctx) => ctx.step("previa", async () => "oi 😀".slice(0, -1)) }))?.state, "completed");
  assert.equal((await get(id)).result, "oi \ufffd");
});

test("encerrar por regra é canceled, e abre pendência quando ninguém decidiu", async () => {
  const quiet = await submit({ now: new Date() });
  await work({ video: async (ctx) => ctx.cancel("a pessoa negou") });
  assert.deepEqual(await get(quiet.id).then((one) => [one.state, one.outcome, one.error]), ["canceled", "not_applied", "a pessoa negou"]);
  assert.equal((await org((q) => listPendingItems(q))).length, 0);
  const { id } = await submit({ now: new Date() });
  await work({ video: async (ctx) => ctx.cancel("ninguém respondeu", { needs_person: true }) });
  assert.deepEqual((await org((q) => listPendingItems(q))).map((item) => [item.execution_id, item.reason]), [[id, "ninguém respondeu"]]);
});

test("refazer a que falhou continua dos passos dados, uma vez, com quem autorizou", async () => {
  const { id } = await submit({ now: new Date(), max_attempts: 1, agent_version: "1" });
  const ran: string[] = [];
  let broken = true;
  const handler: Handler = async (ctx) => {
    await ctx.step("cobrar", async () => ran.push("cobrar"));
    const answer = await ctx.waitFor("ok", { deadline_seconds: 60 });
    await ctx.step("avisar", async () => {
      ran.push("avisar");
      if (broken) throw new Error("fora do ar");
    });
    return answer;
  };
  await assert.rejects(org((q) => retryExecution(q, { id, by: "pessoa:1" })), { code: "invalid_request" });
  await work({ video: handler });
  await work({ video: handler }, { now: () => seconds(new Date(), 61) });
  assert.equal((await get(id)).state, "failed");

  const [first, second] = await Promise.all([1, 2].map(() => org((q) => retryExecution(q, { id, by: "pessoa:1", agent_version: "2" }))));
  assert.deepEqual([first!.execution.id, [first!.created, second!.created].sort()], [second!.execution.id, [false, true]]);
  const again = first!.execution;
  assert.deepEqual([again.operation_id, again.retry_of, again.correlation_id, again.causation_id, again.agent_version], [id, id, id, id, "2"]);
  assert.equal((await org((q) => listPendingItems(q))).length, 0);
  assert.deepEqual((await db.admin("select resolved_by, resolution from autonomy.pending_items")).rows, [{ resolved_by: "pessoa:1", resolution: `retried as ${again.id}` }]);

  broken = false;
  assert.equal((await work({ video: handler }))?.state, "input_required", "a espera que venceu sem resposta é refeita");
  await org((q) => provideInput(q, { execution_id: again.id, name: "ok", value: "sim" }));
  assert.equal((await work({ video: handler }))?.state, "completed");
  assert.deepEqual(ran, ["cobrar", "avisar", "avisar"]);
  assert.equal((await get(id)).state, "failed", "a antiga continua como terminou");
});

test("para outro produto, só a espera por quem pediu é input_required", () => {
  const at = (state: Execution["state"], waiting_for: string | null, started_at: Date | null = T0) => externalState({ state, waiting_for, started_at }, ["endereco"]);
  assert.deepEqual(
    [at("input_required", "input:endereco"), at("input_required", "input:aprovacao"), at("input_required", "children:partes"), at("submitted", null), at("submitted", null, null), at("failed", null)],
    ["input_required", "working", "working", "working", "submitted", "failed"],
  );
});

test("depois do pedido de cancelamento a resposta não entra, e concluir sem saber o efeito é recusado", async () => {
  const { id } = await submit();
  const lease = leaseOf(await claim());
  await assert.rejects(org((q) => q("update autonomy.executions set state = 'completed', outcome = 'unknown' where id = $1", [id])), { code: "23514" });
  await org((q) => cancelExecution(q, id));
  assert.equal(await org((q) => provideInput(q, { execution_id: id, name: "ok", value: 1 })), false);
  assert.ok(lease.token);
});

test("recusar o trabalho não abre pendência", async () => {
  const { id } = await submit({ now: new Date() });
  assert.equal((await work({ video: async (ctx) => ctx.reject("fora do escopo") }))?.state, "rejected");
  assert.deepEqual(await get(id).then((execution) => [execution.outcome, execution.error]), ["not_applied", "fora do escopo"]);
  assert.equal((await org((q) => listPendingItems(q))).length, 0);
});

test("quem trabalha diz quando nada foi feito, terminando ou falhando", async () => {
  const outcomeOf = async (handler: Handler) => {
    const { id } = await submit({ now: new Date() });
    await work({ video: handler });
    return get(id).then((execution) => [execution.state, execution.outcome]);
  };
  assert.deepEqual(await outcomeOf(async (ctx) => ctx.finishWithoutEffect({ motivo: "negado" })), ["completed", "not_applied"]);
  assert.deepEqual(await outcomeOf(async () => { throw new AutonomyError("capability_unavailable", "x", "never", "not_applied"); }), ["failed", "not_applied"]);
  assert.deepEqual(await outcomeOf(async () => { throw new AutonomyError("internal", "x"); }), ["failed", "unknown"]);
});

const child = (agent: string, extra = {}) => ({ kind: "parte", agent, goal: `parte de ${agent}`, now: T0, ...extra });

test("EXPERIMENTAL: ciclo, profundidade e orçamento barram a delegação", async () => {
  await submit({ max_depth: 2, budget: { unit: "usd_cents", limit: 100 } });
  const parent = leaseOf(await claim());
  const slice = (limit: number) => ({ budget: { unit: "usd_cents", limit } });
  await assert.rejects(org((q) => spawnChild(q, parent, child("produtor", slice(1)))), { code: "cycle_detected" });
  await assert.rejects(org((q) => spawnChild(q, parent, child("narrativa"))), { code: "invalid_request" });
  // Seis pedidos simultâneos de 30 sobre um limite de 100: cabem três.
  const spawned = await Promise.allSettled(Array.from({ length: 6 }, () => org((q) => spawnChild(q, parent, child("narrativa", slice(30))))));
  assert.equal(spawned.filter((result) => result.status === "fulfilled").length, 3);
  assert.ok(spawned.every((result) => result.status === "fulfilled" || (result.reason as AutonomyError).code === "budget_exceeded"));

  const one = leaseOf(await claim(T0, ["parte"]));
  await assert.rejects(org((q) => spawnChild(q, one, child("produtor", slice(1)))), { code: "cycle_detected" });
  const two = await org((q) => spawnChild(q, one, child("visual", slice(10))));
  assert.deepEqual([two.depth, two.lineage, two.causation_id], [2, ["produtor", "narrativa"], one.id]);
  await org((q) => cancelExecution(q, (parent.id)));
  await assert.rejects(org((q) => spawnChild(q, one, child("som", slice(1)))), { code: "canceled" });
});

test("EXPERIMENTAL: além da profundidade máxima não se delega", async () => {
  await submit({ max_depth: 1 });
  const parent = leaseOf(await claim());
  await org((q) => spawnChild(q, parent, child("narrativa")));
  const one = leaseOf(await claim(T0, ["parte"]));
  await assert.rejects(org((q) => spawnChild(q, one, child("visual"))), { code: "depth_exceeded" });
});

test("EXPERIMENTAL: cancelar o pai alcança filhos e netos de uma vez", async () => {
  const { id } = await submit();
  const parent = leaseOf(await claim());
  const running = await org((q) => spawnChild(q, parent, child("narrativa")));
  const one = leaseOf(await claim(T0, ["parte"]));
  const [idle, grandchild] = [await org((q) => spawnChild(q, parent, child("visual"))), await org((q) => spawnChild(q, one, child("som")))];
  await org((q) => cancelExecution(q, id));
  assert.deepEqual([(await get(idle.id)).state, (await get(grandchild.id)).state], ["canceled", "canceled"]);
  assert.equal((await org((q) => heartbeat(q, one, { lease_seconds: 60, now: T0 })))?.cancel_requested, true);
  assert.equal(running.id, one.id);
});

test("EXPERIMENTAL: pai que termina não deixa filho órfão rodando", async () => {
  await submit();
  const parent = leaseOf(await claim());
  const idle = await org((q) => spawnChild(q, parent, child("visual")));
  await org((q) => completeExecution(q, parent));
  assert.equal((await get(idle.id)).state, "canceled");
});

test("EXPERIMENTAL: o pai dorme e acorda quando o último filho termina, mesmo com todos terminando juntos", async () => {
  for (let round = 0; round < 5; round += 1) {
    await db.admin("truncate autonomy.executions cascade");
    await submit({ now: new Date() });
    const video: Handler = async (ctx) => {
      for (const agent of ["narrativa", "visual", "edicao"]) await ctx.tx(`delega-${agent}`, (q) => spawnChild(q, ctx.lease, { kind: "parte", agent, goal: agent }).then((one) => one.id));
      const { timed_out, children } = await ctx.waitForChildren("partes", { deadline_seconds: 3600 });
      return { timed_out, results: children.map((one) => one.result).sort() };
    };
    const parte: Handler = async (ctx) => ctx.execution.agent;
    assert.equal((await work({ video }))?.state, "input_required");
    assert.equal(await work({ video }), null);
    await Promise.all([work({ parte }), work({ parte }), work({ parte })]);
    const done = await work({ video });
    assert.equal(done?.state, "completed");
    assert.deepEqual((await get(done!.execution.id)).result, { timed_out: false, results: ["edicao", "narrativa", "visual"] });
  }
});

test("EXPERIMENTAL: dois filhos terminando ao mesmo tempo, com a ordem fixada, acordam o pai", async () => {
  const { id } = await submit();
  const parent = await claim();
  for (const agent of ["narrativa", "visual"]) await org((q) => spawnChild(q, leaseOf(parent), child(agent)));
  await org((q) => suspendExecution(q, leaseOf(parent), { waiting_for: "children:partes", deadline_seconds: 3600, now: T0 }));
  const [one, two] = [leaseOf(await claim(T0, ["parte"])), leaseOf(await claim(T0, ["parte"]))];
  let second: Promise<Execution> | undefined;
  await org(async (q) => {
    await completeExecution(q, one, { now: T0 });
    // O segundo termina antes de o primeiro confirmar: ou espera a trava, ou não o vê.
    second = org((other) => completeExecution(other, two, { now: T0 }));
    await Promise.race([second, untilBlocked(db)]);
  });
  await second;
  assert.equal((await get(id)).state, "submitted");
});

test("EXPERIMENTAL: delegar e cancelar ao mesmo tempo não travam um ao outro", async () => {
  const { id } = await submit({ now: new Date() });
  let canceling: Promise<Execution | null> | undefined;
  const result = await work({
    video: async (ctx) => {
      await ctx.tx("delegar", async (q) => {
        canceling = org((other) => cancelExecution(other, id));
        canceling.catch(() => undefined);
        await untilBlocked(db);
        return (await spawnChild(q, ctx.lease, { kind: "parte", agent: "narrativa", goal: "g" })).id;
      });
      await canceling;
      await ctx.step("depois", async () => assert.fail("já foi cancelada"));
    },
  });
  assert.equal((await canceling)?.id, id);
  assert.equal(result?.state, "canceled");
  assert.deepEqual((await db.admin("select state from autonomy.executions")).rows, [{ state: "canceled" }, { state: "canceled" }]);
});

test("sem filtro na consulta, o banco ainda esconde execução, passo e pendência de outra organização", async () => {
  await submit({ now: new Date(), max_attempts: 1 });
  await work({ video: async (ctx) => { await ctx.step("a", async () => 1); throw new Error("x"); } });
  const other = db.forOrganization(newOrganization());
  for (const table of ["executions", "execution_steps", "pending_items"]) {
    assert.equal((await db.admin(`select 1 from autonomy.${table}`)).rows.length, 1, table);
    assert.equal((await other((q) => q(`select 1 from autonomy.${table}`))).rows.length, 0, table);
  }
});

test("uma organização não vê, não pega e não cancela execução de outra", async () => {
  const { id } = await submit();
  const other = db.forOrganization(newOrganization());
  assert.equal(await other((q) => getExecution(q, id)), null);
  assert.equal(await other((q) => claimExecution(q, { kinds: ["video"], lease_seconds: 1, max_run_seconds: 1, now: T0 })), null);
  assert.equal(await other((q) => cancelExecution(q, id)), null);
  assert.equal(await other((q) => provideInput(q, { execution_id: id, name: "x", value: 1 })), false);
  assert.ok(await org((q) => claimExecution(q, { kinds: ["video"], lease_seconds: 1, max_run_seconds: 1, now: T0 })));
});
