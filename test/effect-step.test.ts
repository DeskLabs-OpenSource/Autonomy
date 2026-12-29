// `ctx.effect`: o efeito externo como passo de uma execução. Só com os dois módulos que ele une.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { beginEffect, listUnknownEffects, resolveEffect, type SendResult } from "../src/effects.ts";
import { claimExecution, getExecution, listPendingItems, provideInput, retryExecution, submitExecution, type Execution, type RootExecution } from "../src/executions.ts";
import type { Transact } from "../src/shared.ts";
import { workOnce, type EffectStep, type Handler } from "../src/worker.ts";
import { createTestDb, newOrganization, seconds, type TestDb } from "./db.ts";

let db: TestDb;
let org: Transact;
before(async () => {
  db = await createTestDb(["executions", "effects"]);
});
beforeEach(async () => {
  await db.admin("truncate autonomy.executions, autonomy.effects cascade");
  org = db.forOrganization(newOrganization());
});
after(() => db.close());

const T0 = new Date("2026-12-29T12:00:00Z");
const DAY = 86_400;
const submit = async (input: Partial<RootExecution> = {}): Promise<string> =>
  (await org((q) => submitExecution(q, { kind: "avisar", agent: "a", goal: "g", now: T0, ...input }))).execution.id;
const get = async (id: string): Promise<Execution> => (await org((q) => getExecution(q, id)))!;
const work = async (handler: Handler, after = 0) => (await workOnce({ system: db.system, forOrganization: db.forOrganization, handlers: { avisar: handler }, now: () => seconds(T0, after) }))?.state;
const timeout = (): Promise<SendResult> => Promise.reject(new Error("timeout"));

test("resposta perdida: a execução não conclui, repete com a mesma chave e só então guarda o passo", async () => {
  const id = await submit();
  const keys: string[] = [];
  const handler: Handler = (ctx) =>
    ctx.effect("avisar", { body: 1, key_ttl_seconds: DAY, send: async ({ idempotency_key }) => (keys.push(idempotency_key), keys.length === 1 ? timeout() : { outcome: "applied", receipt: "r" }) });
  assert.equal(await work(handler), "submitted");
  assert.deepEqual(await get(id).then((one) => [one.outcome, one.open_effects]), ["unknown", ["avisar"]]);
  assert.equal(await work(handler, 10), "completed");
  assert.deepEqual(await get(id).then((one) => [one.outcome, one.open_effects, one.result]), ["applied", [], { outcome: "applied", receipt: "r" }]);
  assert.deepEqual([keys.length, new Set(keys).size], [2, 1]);
});

test("quem engole a dúvida não consegue concluir, recusar nem dizer que nada foi feito", async () => {
  const swallow = (ctx: Parameters<Handler>[0]) => ctx.effect("avisar", { body: 1, send: timeout }).catch(() => undefined);
  const ends: Handler[] = [
    async (ctx) => void (await swallow(ctx)),
    async (ctx) => (await swallow(ctx), ctx.reject("deixa pra lá")),
    async (ctx) => (await swallow(ctx), ctx.finishWithoutEffect(null)),
    async (ctx) => (await swallow(ctx), ctx.cancel("desisti")),
  ];
  for (const [index, handler] of ends.entries()) {
    const id = await submit({ max_attempts: 1 });
    assert.equal(await work(handler), index === 3 ? "canceled" : "failed");
    assert.equal((await get(id)).outcome, "unknown");
  }
});

test("com a chamada de um processo morto ainda no ar, adia até o fim do voo sem gastar tentativa, e confere", async () => {
  const id = await submit();
  let checked = 0;
  const alive: Handler = (ctx) => ctx.effect("avisar", { body: 1, check: async () => (checked += 1, { found: true, receipt: "achado" }), send: () => assert.fail("não pode repetir") });
  // O que um SIGKILL no meio da chamada deixa no banco, com os padrões: reserva de 60 s e voo de 120 s.
  await db.system((q) => claimExecution(q, { kinds: ["avisar"], lease_seconds: 60, max_run_seconds: 900, now: T0 }));
  await org((q) => beginEffect(q, { operation: `${id}/avisar`, body: 1, now: T0 }));
  assert.equal(await work(alive, 60), undefined, "a reserva venceu e a espera começou");
  assert.equal(await work(alive, 70), "submitted");
  assert.deepEqual(await get(id).then((one) => [one.attempts, one.run_at]), [1, seconds(T0, 120)]);
  assert.equal(await work(alive, 119), undefined);
  assert.equal(await work(alive, 120), "completed");
  assert.deepEqual([checked, (await get(id)).attempts], [1, 2]);
});

test("recusa que vale repetir não vira passo; recusa definitiva vira, e a execução não diz que aplicou", async () => {
  const id = await submit();
  let calls = 0;
  const handler: Handler = async (ctx) => {
    const done = await ctx.effect("avisar", { body: 1, send: async () => (calls += 1, { outcome: "not_applied", reason: calls === 1 ? "fora do ar" : "número inválido", retryable: calls === 1 }) });
    return done.outcome;
  };
  assert.equal(await work(handler), "submitted");
  assert.deepEqual(await get(id).then((one) => [one.error, one.open_effects]), ["avisar: fora do ar", []]);
  assert.equal(await work(handler, 10), "completed");
  assert.deepEqual([(await get(id)).outcome, calls], ["not_applied", 2]);
});

test("sem autorização não há dúvida: nada saiu", async () => {
  const id = await submit({ max_attempts: 1 });
  await work((ctx) => ctx.effect("avisar", { body: 1, authorize: () => Promise.reject(new Error("sem aprovação")), send: () => assert.fail("não pode sair") }));
  assert.deepEqual(await get(id).then((one) => [one.state, one.error, one.open_effects]), ["failed", "sem aprovação", []]);

  // Recusada a primeira, o conteúdo novo pede autorização de novo: a linha antiga diz `not_applied`, e não dúvida.
  const second = await submit({ max_attempts: 2 });
  await work((ctx) => ctx.effect("avisar", { body: 1, send: async () => ({ outcome: "not_applied", reason: "fora do ar", retryable: true }) }));
  assert.equal(await work((ctx) => ctx.effect("avisar", { body: 2, authorize: () => Promise.reject(new Error("sem aprovação")), send: () => assert.fail("não pode sair") }), 10), "failed");
  assert.deepEqual((await get(second)).open_effects, []);
});

test("refazer a que falhou não cobra de novo, e aproveita o que a pessoa conferiu", async () => {
  const id = await submit({ max_attempts: 1 });
  const sent: string[] = [];
  const facts: unknown[] = [];
  const handler: Handler = async (ctx) => {
    await ctx.effect("cobrar", { body: 1, send: async () => (sent.push("cobrar"), { outcome: "applied" }) });
    return ctx.effect("avisar", { body: 1, send: async () => (sent.push("avisar"), timeout()), on_applied: async (_q, effect) => void facts.push(effect.receipt) });
  };
  assert.equal(await work(handler), "failed");
  assert.equal((await org((q) => listPendingItems(q))).length, 1);
  const [effect] = await org((q) => listUnknownEffects(q));
  await org((q) => resolveEffect(q, { operation: effect!.operation, outcome: "applied", by: "pessoa:1", reason: "chegou", receipt: "n-1" }));
  await org((q) => retryExecution(q, { id, by: "pessoa:1", now: T0 }));
  assert.equal(await work(handler), "completed");
  assert.deepEqual([sent, facts], [["cobrar", "avisar"], ["n-1"]]);
});

test("refazer envia de novo o efeito recusado, e só ele", async () => {
  const id = await submit({ max_attempts: 1 });
  const sent: string[] = [];
  let fixed = false;
  const handler: Handler = async (ctx) => {
    await ctx.effect("cobrar", { body: 1, send: async () => (sent.push("cobrar"), { outcome: "applied" }) });
    // Um passo comum pode ter a mesma forma de uma recusa: ele não é efeito, e não roda de novo.
    await ctx.tx("anotar", async () => (sent.push("anotar"), { outcome: "not_applied", reason: "nada a anotar" }));
    const done = await ctx.effect("avisar", { body: 1, send: async () => (sent.push("avisar"), fixed ? { outcome: "applied" } : { outcome: "not_applied", reason: "número inválido" }) });
    if (done.outcome === "not_applied") throw new Error(done.reason);
  };
  assert.equal(await work(handler), "failed");
  fixed = true;
  await org((q) => retryExecution(q, { id, by: "pessoa:1", now: T0 }));
  assert.equal(await work(handler), "completed");
  assert.deepEqual(sent, ["cobrar", "anotar", "avisar", "avisar"]);
});

test("refazer o que uma regra encerrou com pendência pergunta de novo e não repete o efeito aplicado", async () => {
  const id = await submit();
  const sent: string[] = [];
  const handler: Handler = async (ctx) => {
    await ctx.effect("cobrar", { body: 1, send: async () => (sent.push("cobrar"), { outcome: "applied" }) });
    // Com o id no nome, a refeita pede de novo em vez de esperar pelo pedido que venceu.
    await ctx.tx(`pedir/${ctx.execution.id}`, async () => sent.push("pedir"));
    const answer = await ctx.waitFor("ok", { deadline_seconds: 60 });
    if (!answer.answered) return ctx.cancel("ninguém respondeu", { needs_person: true });
    return answer.value;
  };
  assert.equal(await work(handler), "input_required");
  assert.equal(await work(handler, 61), "canceled");
  const { execution } = await org((q) => retryExecution(q, { id, by: "pessoa:1", now: seconds(T0, 61) }));
  assert.equal((await org((q) => listPendingItems(q))).length, 0);
  assert.equal(await work(handler, 61), "input_required");
  await org((q) => provideInput(q, { execution_id: execution.id, name: "ok", value: "sim", now: seconds(T0, 62) }));
  assert.equal(await work(handler, 62), "completed");
  assert.deepEqual([sent, (await get(id)).state], [["cobrar", "pedir", "pedir"], "canceled"]);

  const denied = await submit();
  assert.equal(await work((ctx) => ctx.cancel("a pessoa negou")), "canceled");
  await assert.rejects(org((q) => retryExecution(q, { id: denied, by: "pessoa:1" })), { code: "invalid_request" }, "uma pessoa decidiu: não se refaz");
});

test("pedido inválido não abre dúvida, e não apaga a que já existia", async () => {
  const fail = () => assert.fail("não pode sair");
  const invalid: Partial<EffectStep>[] = [{ body: Number.NaN }, { flight_seconds: 0 }, { flight_seconds: 1.5 }, { operation: "" }];
  for (const wrong of invalid) {
    const id = await submit({ max_attempts: 1 });
    assert.equal(await work((ctx) => ctx.effect("avisar", { body: 1, send: fail, ...wrong })), "failed");
    assert.deepEqual(await get(id).then((one) => [one.outcome, one.open_effects]), ["not_applied", []], JSON.stringify(wrong));

    const doubtful = await submit({ max_attempts: 2 });
    await work((ctx) => ctx.effect("avisar", { body: 1, send: timeout }));
    assert.equal(await work((ctx) => ctx.effect("avisar", { body: 1, send: fail, ...wrong }), 10), "failed");
    assert.deepEqual(await get(doubtful).then((one) => [one.outcome, one.open_effects]), ["unknown", ["avisar"]], JSON.stringify(wrong));
  }
});

test("um passo com o nome interno de um efeito é recusado, e o efeito não é pulado em silêncio", async () => {
  const id = await submit({ max_attempts: 1 });
  let sent = 0;
  const state = await work(async (ctx) => {
    await ctx.step("effect:avisar", async () => ({ outcome: "applied" }));
    await ctx.effect("avisar", { body: 1, send: async () => ((sent += 1), { outcome: "applied" }) });
  });
  assert.deepEqual([state, sent], ["failed", 0]);
  assert.match((await get(id)).error ?? "", /used twice/);
});
