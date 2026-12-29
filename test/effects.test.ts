import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { beginEffect, listUnknownEffects, operationFor, resolveEffect, runEffect, settleEffect, type Attempt, type CheckResult, type RunEffectRequest, type SendResult } from "../src/effects.ts";
import type { Transact } from "../src/shared.ts";
import { createTestDb, newOrganization, seconds, type TestDb } from "./db.ts";

let db: TestDb;
before(async () => {
  db = await createTestDb(["effects"]);
  await db.admin("create table public.facts (operation text primary key); grant select, insert on public.facts to autonomy_app");
});
after(() => db.close());

const T0 = new Date("2026-12-29T12:00:00Z");
const DAY = 86_400;

/** Um receptor de fora: guarda o que aplicou por chave, e pode perder a resposta. */
function receiver(honorsKey: boolean) {
  const applied: Attempt[] = [];
  const calls: Attempt[] = [];
  return {
    applied,
    calls,
    async send(attempt: Attempt, loseAnswer = false): Promise<SendResult> {
      calls.push(attempt);
      if (!honorsKey || !applied.some((one) => one.idempotency_key === attempt.idempotency_key)) applied.push(attempt);
      if (loseAnswer) throw new Error("socket hang up");
      return { outcome: "applied", receipt: { id: "recibo-1" } };
    },
  };
}
const run = (org: Transact, request: Partial<RunEffectRequest> & Pick<RunEffectRequest, "send">) => runEffect(org, { operation: "op", body: { valor: 1 }, now: T0, ...request });

test("chave e corpo já estão gravados quando a chamada sai", async () => {
  const org = db.forOrganization(newOrganization());
  await run(org, {
    send: async (attempt) => {
      const { rows } = await org((q) => q("select * from autonomy.effects"));
      assert.deepEqual([rows[0].idempotency_key, rows[0].body, rows[0].outcome], [attempt.idempotency_key, '{"valor":1}', "unknown"]);
      return { outcome: "applied" };
    },
  });
});

test("aplicado não roda de novo, e o corpo some da tabela", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(false);
  await run(org, { send: (attempt) => other.send(attempt) });
  const again = await run(org, { body: { valor: 2 }, send: (attempt) => other.send(attempt) });
  assert.deepEqual([other.calls.length, again.outcome, again.deduplicated, again.same_body], [1, "applied", true, false]);
  assert.deepEqual([again.effect.receipt, again.effect.body], [{ id: "recibo-1" }, null]);
});

test("resposta perdida vira unknown, e a repetição usa a mesma chave e o mesmo corpo", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(true);
  const first = await run(org, { send: (attempt) => other.send(attempt, true) });
  assert.deepEqual([first.outcome, first.effect.reason], ["unknown", "socket hang up"]);
  const second = await run(org, { body: { valor: 999 }, key_ttl_seconds: DAY, send: (attempt) => other.send(attempt) });
  assert.equal(second.outcome, "applied");
  assert.equal(second.same_body, false);
  assert.equal(other.applied.length, 1);
  assert.deepEqual(other.calls.map((call) => [call.idempotency_key, call.body]), Array(2).fill([first.effect.idempotency_key, { valor: 1 }]));
});

test("receptor que não declara respeitar a chave nunca recebe a repetição", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(false);
  await run(org, { send: (attempt) => other.send(attempt, true) });
  const second = await run(org, { send: (attempt) => other.send(attempt) });
  assert.deepEqual([second.outcome, other.calls.length], ["unknown", 1]);
});

test("passado o prazo em que o receptor guarda a chave, não se repete", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(true);
  await run(org, { send: (attempt) => other.send(attempt, true) });
  const late = await run(org, { key_ttl_seconds: DAY, now: seconds(T0, DAY), send: (attempt) => other.send(attempt) });
  assert.deepEqual([late.outcome, other.calls.length], ["unknown", 1]);
});

test("a conferência que não achou não vira not_applied", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(false);
  const missing = async (): Promise<CheckResult> => ({ found: false, absence_is_proof: false });
  await run(org, { check: missing, send: (attempt) => other.send(attempt, true) });
  const second = await run(org, { check: missing, send: (attempt) => other.send(attempt) });
  assert.deepEqual([second.outcome, other.calls.length], ["unknown", 1]);
  const failing = await run(org, { check: () => Promise.reject(new Error("fora do ar")), send: (attempt) => other.send(attempt) });
  assert.deepEqual([failing.outcome, other.calls.length], ["unknown", 1]);
});

test("a conferência que achou resolve sem repetir", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(false);
  const check = async (attempt: Attempt): Promise<CheckResult> =>
    other.applied.some((one) => one.idempotency_key === attempt.idempotency_key) ? { found: true, receipt: { id: "achado" } } : { found: false, absence_is_proof: false };
  const result = await run(org, { check, send: (attempt) => other.send(attempt, true) });
  assert.deepEqual([result.outcome, result.effect.resolved_by, result.effect.receipt, other.calls.length], ["applied", "query", { id: "achado" }, 1]);
});

test("ausência provada repete, com a mesma chave", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(false);
  const first = await run(org, { send: () => Promise.reject(new Error("timeout")) });
  const second = await run(org, { check: async () => ({ found: false, absence_is_proof: true }), send: (attempt) => other.send(attempt) });
  assert.equal(second.outcome, "applied");
  assert.equal(other.calls[0]?.idempotency_key, first.effect.idempotency_key);
  assert.equal(other.calls[0]?.attempt, 2);
});

test("recusa conhecida permite tentar de novo, com chave e corpo novos", async () => {
  const org = db.forOrganization(newOrganization());
  const first = await run(org, { send: async () => ({ outcome: "not_applied", reason: "horário ocupado" }) });
  const other = receiver(true);
  const second = await run(org, { body: { valor: 2 }, send: (attempt) => other.send(attempt) });
  assert.deepEqual([first.outcome, second.outcome, second.same_body], ["not_applied", "applied", true]);
  assert.notEqual(second.effect.idempotency_key, first.effect.idempotency_key);
  assert.deepEqual(other.calls[0]?.body, { valor: 2 });
});

test("duas conexões ao mesmo tempo fazem uma chamada", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(false);
  // A chamada só responde depois de as outras sete voltarem: o resultado não depende da pressa da máquina.
  let returned = 0;
  let release = (): void => undefined;
  const othersReturned = Promise.race([new Promise<void>((resolve) => (release = resolve)), sleep(5000, undefined, { ref: false })]);
  const attempt = () => run(org, { send: async (sent) => (await othersReturned, other.send(sent)) }).then((result) => (++returned === 7 && release(), result));
  const results = await Promise.all(Array.from({ length: 8 }, attempt));
  assert.equal(other.calls.length, 1);
  assert.equal(results.filter((result) => result.in_progress).length, 7);
});

test("processo morto no meio da chamada deixa unknown, e a retomada confere", async () => {
  const organization = newOrganization();
  const org = db.forOrganization(organization);
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./fixtures/die-in-effect.ts", import.meta.url)), db.url("app"), organization, "op"], { encoding: "utf8" });
  assert.equal(child.signal, "SIGKILL", child.stderr);
  const key = child.stdout.trim();
  await sleep(1100);
  assert.deepEqual((await org((q) => listUnknownEffects(q))).map((effect) => effect.idempotency_key), [key]);
  const asked: string[] = [];
  const result = await runEffect(org, {
    operation: "op",
    body: { valor: 1 },
    check: async (attempt) => (asked.push(attempt.idempotency_key), { found: true }),
    send: () => assert.fail("não pode repetir"),
  });
  assert.deepEqual([result.outcome, asked], ["applied", [key]]);
});

test("o fato do produto e o recibo entram juntos, uma vez", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(true);
  let fail = true;
  const request: RunEffectRequest = {
    operation: "fato-1",
    body: 1,
    now: T0,
    key_ttl_seconds: DAY,
    send: (attempt) => other.send(attempt),
    on_applied: async (q, effect) => {
      await q("insert into public.facts values ($1)", [effect.operation]);
      if (fail) throw new Error("banco caiu");
    },
  };
  await assert.rejects(runEffect(org, request), /banco caiu/);
  assert.deepEqual((await db.admin("select * from public.facts")).rows, []);
  fail = false;
  assert.equal((await runEffect(org, { ...request, now: seconds(T0, 200) })).outcome, "applied");
  await runEffect(org, { ...request, now: seconds(T0, 400) });
  assert.equal((await db.admin("select * from public.facts")).rows.length, 1);
  assert.equal(other.applied.length, 1);
});

test("quem perdeu a vez ainda grava que aplicou, mas não que falhou", async () => {
  const org = db.forOrganization(newOrganization());
  const slow = await org((q) => beginEffect(q, { operation: "op", body: 1, flight_seconds: 1, now: T0 }));
  const next = await org((q) => beginEffect(q, { operation: "op", body: 1, now: seconds(T0, 2) }));
  assert.ok(slow.action === "send" && next.action === "resolve");
  assert.equal((await org((q) => settleEffect(q, slow.effect, slow.token, { outcome: "not_applied", reason: "x" }))).settled, false);
  assert.equal((await org((q) => settleEffect(q, slow.effect, slow.token, { outcome: "applied" }))).effect.outcome, "applied");
  assert.equal((await org((q) => settleEffect(q, next.effect, next.token, { outcome: "not_applied", reason: "x" }))).effect.outcome, "applied");
});

test("sexta, segunda e sexta de novo são operações diferentes; só repetir na incerteza é a mesma", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(true);
  const move = async (day: string, loseAnswer = false) => {
    const named = await org((q) => operationFor(q, "ligacao-1/remarcar/compromisso-9", { day }));
    return (await runEffect(org, { ...named, body: { day }, key_ttl_seconds: DAY, send: (attempt) => other.send(attempt, loseAnswer) })).effect.seq;
  };
  assert.deepEqual([await move("sexta"), await move("segunda"), await move("sexta", true), await move("sexta"), await move("sexta")], [1, 2, 3, 3, 4]);
  assert.deepEqual(other.applied.map((attempt) => attempt.body), [{ day: "sexta" }, { day: "segunda" }, { day: "sexta" }, { day: "sexta" }]);
});

test("uma pessoa resolve o incerto, mas não com a chamada no ar", async () => {
  const org = db.forOrganization(newOrganization());
  await org((q) => beginEffect(q, { operation: "op", body: 1, flight_seconds: 60, now: T0 }));
  const say = (now: Date) => org((q) => resolveEffect(q, { operation: "op", outcome: "applied", by: "pessoa:1", reason: "vi no painel do outro lado", now }));
  assert.equal(await say(seconds(T0, 59)), null);
  assert.equal((await say(seconds(T0, 60)))?.resolved_by, "person");
  assert.equal((await org((q) => listUnknownEffects(q))).length, 0);
});

test("a mesma operação em duas organizações são duas, e uma não vê a outra", async () => {
  const [a, b] = [db.forOrganization(newOrganization()), db.forOrganization(newOrganization())];
  const other = receiver(false);
  await run(a, { send: (attempt) => other.send(attempt) });
  await run(b, { send: (attempt) => other.send(attempt) });
  assert.equal(other.calls.length, 2);
  assert.equal((await b((q) => q("select * from autonomy.effects"))).rows.length, 1);
});
