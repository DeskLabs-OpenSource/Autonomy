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

test("resposta perdida e depois recusa: a dúvida da primeira continua, com a mesma chave", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(true);
  const first = await run(org, { key_ttl_seconds: DAY, send: (attempt) => other.send(attempt, true) });
  const refused = await run(org, { key_ttl_seconds: DAY, send: async () => ({ outcome: "not_applied", reason: "ECONNREFUSED", retryable: true }) });
  assert.deepEqual([refused.outcome, refused.retryable, refused.effect.reason, refused.effect.body], ["unknown", false, "ECONNREFUSED", '{"valor":1}']);
  const third = await run(org, { key_ttl_seconds: DAY, send: (attempt) => other.send(attempt) });
  assert.deepEqual([third.outcome, third.effect.idempotency_key, other.applied.length], ["applied", first.effect.idempotency_key, 1]);
});

test("a recusa encerra a dúvida se gastou a chave, ou se a ausência foi provada depois do prazo enviado", async () => {
  const refuse = async (): Promise<SendResult> => ({ outcome: "not_applied", reason: "recusado" });
  const lose = (): Promise<SendResult> => Promise.reject(new Error("timeout"));
  const absent = async (): Promise<CheckResult> => ({ found: false, absence_is_proof: true });

  const spent = db.forOrganization(newOrganization());
  await run(spent, { key_ttl_seconds: DAY, send: lose });
  assert.equal((await run(spent, { key_ttl_seconds: DAY, send: async () => ({ outcome: "not_applied", reason: "horário ocupado", key_spent: true }) })).outcome, "not_applied");

  const timed = db.forOrganization(newOrganization());
  const ask = (seconds_later: number, send: RunEffectRequest["send"], expiry_honored = true) => run(timed, { check: absent, expiry_honored, flight_seconds: 60, now: seconds(T0, seconds_later), send });
  let sent: Date | undefined;
  await ask(0, (attempt) => ((sent = attempt.expires_at), lose()));
  assert.deepEqual(sent, seconds(T0, 60));
  assert.equal((await ask(59, refuse)).outcome, "unknown", "o primeiro pedido ainda pode chegar");
  // A segunda tentativa, aos 59, também levou prazo: vale até os 119.
  assert.equal((await ask(118, refuse)).outcome, "unknown");
  assert.equal((await ask(300, refuse)).outcome, "not_applied");

  const untimed = db.forOrganization(newOrganization());
  await run(untimed, { check: absent, send: lose });
  assert.equal((await run(untimed, { check: absent, now: seconds(T0, DAY), send: refuse })).outcome, "unknown", "sem prazo garantido, ausência não encerra");
});

test("a pessoa disse que não, e a primeira tentativa respondeu depois: recibo com a chave dele, e a outra chave não some", async () => {
  const org = db.forOrganization(newOrganization());
  const begin = (body: number, at: number) => org((q) => beginEffect(q, { operation: "op", body, flight_seconds: 1, now: seconds(T0, at) }));
  const first = await begin(1, 0);
  await org((q) => resolveEffect(q, { operation: "op", outcome: "not_applied", by: "pessoa:1", reason: "não vi lá", now: seconds(T0, 2) }));
  const second = await begin(2, 3);
  assert.ok(first.action === "send" && second.action === "send" && first.effect.idempotency_key !== second.effect.idempotency_key);
  const late = await org((q) => settleEffect(q, first.effect, first.token, { outcome: "applied", receipt: "recibo-1" }));
  assert.deepEqual([late.effect.receipt, late.effect.idempotency_key, late.effect.body_hash], ["recibo-1", first.effect.idempotency_key, first.effect.body_hash]);
  assert.deepEqual(late.effect.other_keys, [{ idempotency_key: second.effect.idempotency_key, outcome: "unknown" }]);
  const { effect, settled } = await org((q) => settleEffect(q, second.effect, second.token, { outcome: "applied", receipt: "recibo-2" }));
  assert.deepEqual([settled, effect.receipt, effect.other_keys.at(-1)], [false, "recibo-1", { idempotency_key: second.effect.idempotency_key, outcome: "applied", receipt: "recibo-2" }]);
});

test("aplicado por uma pessoa, o fato do produto entra na chamada seguinte, uma vez", async () => {
  const org = db.forOrganization(newOrganization());
  const request: Partial<RunEffectRequest> & Pick<RunEffectRequest, "send"> = {
    operation: "fato-2",
    send: () => Promise.reject(new Error("timeout")),
    on_applied: async (q, effect) => void (await q("insert into public.facts values ($1)", [`${effect.operation}/${effect.receipt}`])),
  };
  await run(org, request);
  await org((q) => resolveEffect(q, { operation: "fato-2", outcome: "applied", by: "pessoa:1", reason: "está lá", receipt: "n-7" }));
  const results = await Promise.all([run(org, request), run(org, request), run(org, request)]);
  assert.ok(results.every((result) => result.outcome === "applied" && result.deduplicated));
  assert.deepEqual((await db.admin("select operation from public.facts where operation like 'fato-2%'")).rows, [{ operation: "fato-2/n-7" }]);
});

test("autorizar entra na transação da chave: recusou, nada foi gravado nem enviado; repetir não pede de novo", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(true);
  let asked = 0;
  await assert.rejects(run(org, { authorize: () => Promise.reject(new Error("sem aprovação")), send: (attempt) => other.send(attempt) }), /sem aprovação/);
  assert.deepEqual([other.calls.length, (await org((q) => q("select * from autonomy.effects"))).rows.length], [0, 0]);
  const authorize = async (): Promise<void> => void (asked += 1);
  await run(org, { authorize, send: async () => ({ outcome: "not_applied", reason: "fora do ar" }) });
  await run(org, { authorize, key_ttl_seconds: DAY, send: (attempt) => other.send(attempt, true) });
  await run(org, { authorize, key_ttl_seconds: DAY, send: async () => ({ outcome: "not_applied", reason: "recusado", key_spent: true }) });
  assert.equal(asked, 1);
  await run(org, { authorize, body: { valor: 2 }, send: (attempt) => other.send(attempt) });
  assert.equal(asked, 2, "conteúdo novo, autorização nova");
});

test("recibo com meio emoji ou U+0000, em valor ou em nome de campo, não se perde", async () => {
  const org = db.forOrganization(newOrganization());
  const { outcome, effect } = await run(org, { send: async () => ({ outcome: "applied", receipt: { previa: "oi 😀".slice(0, -1), "cam\u0000po": "a\u0000b" } }) });
  assert.deepEqual([outcome, effect.receipt], ["applied", { previa: "oi \ufffd", campo: "ab" }]);
});

test("aplicado não volta atrás nem com update à mão", async () => {
  const org = db.forOrganization(newOrganization());
  await run(org, { send: async () => ({ outcome: "applied", receipt: 1 }) });
  for (const set of ["outcome = 'not_applied'", "receipt = '2'", "idempotency_key = gen_random_uuid()"]) {
    await assert.rejects(org((q) => q(`update autonomy.effects set ${set}`)), { code: "55000" }, set);
  }
});

test("texto refeito na incerteza é outra operação, e o pedido pendente é dito", async () => {
  const org = db.forOrganization(newOrganization());
  const other = receiver(true);
  const say = async (text: string, loseAnswer: boolean) => {
    const named = await org((q) => operationFor(q, "conversa-1/avisar", text));
    await runEffect(org, { ...named, body: text, now: T0, key_ttl_seconds: DAY, send: (attempt) => other.send(attempt, loseAnswer) });
    return [named.seq, named.unresolved.map((one) => one.body)];
  };
  assert.deepEqual(await say("Sexta às 15h.", true), [1, []]);
  assert.deepEqual(await say("Sexta, 15h.", true), [2, ['"Sexta às 15h."']]);
  assert.deepEqual(await say("Sexta às 15h.", true), [1, ['"Sexta, 15h."']], "o primeiro pedido, ainda incerto, é ele mesmo");
  assert.equal(other.applied.length, 2);
  // Outro pedido aplicado depois: voltar ao primeiro é outra intenção, e a dúvida dele continua à vista.
  assert.deepEqual(await say("Segunda.", false), [3, ['"Sexta, 15h."', '"Sexta às 15h."']]);
  assert.deepEqual(await say("Sexta às 15h.", false), [4, ['"Sexta, 15h."', '"Sexta às 15h."']]);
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

test("conferência mais longa que a reserva: quem perdeu a vez não envia", async () => {
  const org = db.forOrganization(newOrganization());
  await runEffect(org, { operation: "lenta", body: 1, now: T0, send: () => Promise.reject(new Error("timeout")) });
  const keys: string[] = [];
  const send = async ({ idempotency_key }: { idempotency_key: string }): Promise<SendResult> => (keys.push(idempotency_key), { outcome: "applied", receipt: "r" });
  const slow = await runEffect(org, {
    operation: "lenta", body: 1, now: seconds(T0, 1), send,
    check: async () => {
      // Enquanto esta conferência demora, a reserva vence, uma pessoa diz que nada foi feito e outro trabalhador envia com chave nova.
      await org((q) => resolveEffect(q, { operation: "lenta", outcome: "not_applied", by: "pessoa:1", reason: "conferi", now: seconds(T0, 200) }));
      await runEffect(org, { operation: "lenta", body: 1, now: seconds(T0, 201), send });
      return { found: false, absence_is_proof: true };
    },
  });
  assert.equal(keys.length, 1, `o efeito saiu ${keys.length} vezes, com ${new Set(keys).size} chaves`);
  assert.equal(slow.outcome, "applied");
});

test("a repetição sai com a reserva inteira, mesmo depois de conferência demorada", async () => {
  const org = db.forOrganization(newOrganization());
  await runEffect(org, { operation: "folga", body: 1, flight_seconds: 1, send: () => Promise.reject(new Error("timeout")) });
  await runEffect(org, {
    operation: "folga", body: 1, flight_seconds: 1,
    check: async () => (await new Promise((done) => setTimeout(done, 700)), { found: false, absence_is_proof: true }),
    send: async ({ expires_at }) => (assert.ok(expires_at.getTime() - Date.now() > 600, "a chamada saiu com a reserva no fim"), { outcome: "applied" }),
  }).then((one) => assert.equal(one.outcome, "applied", one.effect.reason ?? ""));
});
