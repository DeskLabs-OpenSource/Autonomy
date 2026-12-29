import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeSlice, getBudget, openSlice, releaseBudget, reserveBudget, setBudget, settleBudget } from "../src/budget.ts";
import { createTestDb, newOrganization, type TestDb } from "./db.ts";

let db: TestDb;
before(async () => {
  db = await createTestDb(["budget"]);
});
after(() => db.close());

const ref = { scope: "mes/2026-12", unit: "usd_cents" };

test("vinte reservas simultâneas não passam do limite", async () => {
  const org = db.forOrganization(newOrganization());
  await org((q) => setBudget(q, { ...ref, limit: 100 }));
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => org((q) => reserveBudget(q, { ...ref, key: `op-${i}`, amount: 30 }))));
  assert.equal(results.filter((result) => result.ok).length, 3);
  assert.deepEqual(await org((q) => getBudget(q, ref)).then((budget) => [budget?.reserved, budget?.available]), [90, 10]);
});

test("a mesma chave reserva uma vez, mesmo em paralelo", async () => {
  const org = db.forOrganization(newOrganization());
  await org((q) => setBudget(q, { ...ref, limit: 100 }));
  const results = await Promise.all(Array.from({ length: 5 }, () => org((q) => reserveBudget(q, { ...ref, key: "op", amount: 40 }))));
  assert.equal(results.filter((result) => result.ok && !result.deduplicated).length, 1);
  assert.equal((await org((q) => getBudget(q, ref)))?.reserved, 40);
  await assert.rejects(org((q) => reserveBudget(q, { ...ref, key: "op", amount: 41 })), { code: "idempotency_conflict" });
});

test("o acerto usa o gasto real, conta tudo na dúvida e não repete", async () => {
  const org = db.forOrganization(newOrganization());
  await org((q) => setBudget(q, { ...ref, limit: 100 }));
  for (const key of ["a", "b"]) await org((q) => reserveBudget(q, { ...ref, key, amount: 30 }));
  await org((q) => settleBudget(q, { ...ref, key: "a", spent: 12 }));
  await org((q) => settleBudget(q, { ...ref, key: "a", spent: 12 }));
  const budget = await org((q) => settleBudget(q, { ...ref, key: "b" }));
  assert.deepEqual([budget.spent, budget.reserved, budget.available], [42, 0, 58]);
  await assert.rejects(org((q) => releaseBudget(q, { ...ref, key: "a" })), { code: "idempotency_conflict" });
});

test("gasto acima do reservado é registrado e fecha a torneira", async () => {
  const org = db.forOrganization(newOrganization());
  await org((q) => setBudget(q, { ...ref, limit: 50 }));
  await org((q) => reserveBudget(q, { ...ref, key: "a", amount: 40 }));
  assert.equal((await org((q) => settleBudget(q, { ...ref, key: "a", spent: 70 }))).spent, 70);
  assert.deepEqual(await org((q) => reserveBudget(q, { ...ref, key: "b", amount: 1 })), { ok: false, reason: "budget_exceeded", available: 0 });
});

test("a devolução libera o valor, e a mesma chave pode reservar de novo", async () => {
  const org = db.forOrganization(newOrganization());
  await org((q) => setBudget(q, { ...ref, limit: 50 }));
  await org((q) => reserveBudget(q, { ...ref, key: "a", amount: 50 }));
  assert.equal((await org((q) => releaseBudget(q, { ...ref, key: "a" }))).available, 50);
  const again = await org((q) => reserveBudget(q, { ...ref, key: "a", amount: 20 }));
  assert.equal(again.ok && !again.deduplicated && again.reservation.amount, 20);
  assert.equal((await org((q) => getBudget(q, ref)))?.reserved, 20);
});

test("sem limite definido não se gasta", async () => {
  const org = db.forOrganization(newOrganization());
  assert.deepEqual(await org((q) => reserveBudget(q, { ...ref, key: "a", amount: 1 })), { ok: false, reason: "not_found", available: 0 });
});

test("a parte do filho sai do limite do pai, e a sobra volta", async () => {
  const org = db.forOrganization(newOrganization());
  const child = { scope: "filho", unit: ref.unit };
  await org((q) => setBudget(q, { ...ref, limit: 100 }));
  assert.equal((await org((q) => openSlice(q, { ...child, from: ref.scope, limit: 60 }))).ok, true);
  assert.equal((await org((q) => openSlice(q, { ...child, scope: "irmao", from: ref.scope, limit: 60 }))).ok, false);
  await org((q) => reserveBudget(q, { ...child, key: "a", amount: 25 }));
  await org((q) => settleBudget(q, { ...child, key: "a", spent: 20 }));
  await org((q) => reserveBudget(q, { ...child, key: "sem-resposta", amount: 10 }));
  assert.equal((await org((q) => reserveBudget(q, { ...child, key: "b", amount: 31 }))).ok, false);
  const parent = await org((q) => closeSlice(q, { ...child, from: ref.scope }));
  assert.deepEqual([parent.spent, parent.reserved], [30, 0]);
  assert.equal((await org((q) => reserveBudget(q, { ...child, key: "c", amount: 1 }))).ok, false);
});

test("uma organização não gasta o limite de outra", async () => {
  const [a, b] = [newOrganization(), newOrganization()];
  await db.forOrganization(a)((q) => setBudget(q, { ...ref, limit: 100 }));
  assert.equal(await db.forOrganization(b)((q) => getBudget(q, ref)), null);
  assert.equal((await db.forOrganization(b)((q) => reserveBudget(q, { ...ref, key: "a", amount: 1 }))).ok, false);
  assert.equal((await db.forOrganization(b)((q) => q("update autonomy.budgets set limit_amount = 0"))).rowCount, 0);
});
