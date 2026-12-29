import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { cancelApproval, consumeApproval, decideApproval, expireApprovals, listPendingApprovals, requestApproval, type Approval } from "../src/approvals.ts";
import type { Transact } from "../src/shared.ts";
import { createTestDb, newOrganization, seconds, type TestDb } from "./db.ts";

let db: TestDb;
before(async () => {
  db = await createTestDb(["approvals"]);
});
after(() => db.close());

const T0 = new Date("2026-12-29T12:00:00Z");
const action = "mensagem.enviar";
const content = { to: "contato-1", text: "Seu pedido saiu" };
const ask = (org: Transact, now = T0): Promise<Approval> => org((q) => requestApproval(q, { action, content, requested_by: "agente:vendas", expires_in_seconds: 60, now }));
const approve = (org: Transact, approval: Approval, now = T0) =>
  org((q) => decideApproval(q, { id: approval.id, content_hash: approval.content_hash, decision: "approved", decided_by: "pessoa:1", now }));
const consume = (org: Transact, id: string, body: unknown = content, now = T0) => org((q) => consumeApproval(q, { id, action, content: body, consumed_by: "execucao:1", now }));

test("aprovado, o conteúdo exato roda uma vez, em qualquer ordem de chaves", async () => {
  const org = db.forOrganization(newOrganization());
  const approval = await ask(org);
  assert.equal((await approve(org, approval)).ok, true);
  const results = await Promise.all(Array.from({ length: 10 }, () => consume(org, approval.id, { text: content.text, to: content.to })));
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.ok(results.every((result) => result.ok || result.reason === "already_consumed"));
});

test("um caractere diferente, ou outra ação, não roda", async () => {
  const org = db.forOrganization(newOrganization());
  const approval = await ask(org);
  await approve(org, approval);
  assert.deepEqual(await consume(org, approval.id, { ...content, text: "Seu pedido saiu." }), { ok: false, reason: "content_changed" });
  assert.deepEqual(await org((q) => consumeApproval(q, { id: approval.id, action: "mensagem.apagar", content, consumed_by: "x", now: T0 })), { ok: false, reason: "content_changed" });
  assert.equal((await consume(org, approval.id)).ok, true);
});

test("sem decisão, negado, cancelado ou inexistente: não", async () => {
  const org = db.forOrganization(newOrganization());
  const pending = await ask(org);
  assert.deepEqual(await consume(org, pending.id), { ok: false, reason: "pending" });
  await org((q) => decideApproval(q, { id: pending.id, content_hash: pending.content_hash, decision: "denied", decided_by: "pessoa:1", reason: "tom errado", now: T0 }));
  assert.deepEqual(await consume(org, pending.id), { ok: false, reason: "denied" });
  const revoked = await ask(org);
  await approve(org, revoked);
  assert.equal((await org((q) => cancelApproval(q, { id: revoked.id, reason: "mudou" })))?.state, "canceled");
  assert.deepEqual(await consume(org, revoked.id), { ok: false, reason: "canceled" });
  assert.deepEqual(await consume(org, "00000000-0000-0000-0000-000000000000"), { ok: false, reason: "not_found" });
});

test("o prazo é conferido no ato da decisão, sem varredura", async () => {
  const org = db.forOrganization(newOrganization());
  const approval = await ask(org);
  assert.deepEqual(await approve(org, approval, seconds(T0, 60)), { ok: false, reason: "expired" });
  assert.deepEqual(await consume(org, approval.id), { ok: false, reason: "expired" });
});

test("o prazo é conferido no ato do consumo", async () => {
  const org = db.forOrganization(newOrganization());
  const approval = await ask(org);
  await approve(org, approval, seconds(T0, 59));
  assert.deepEqual(await consume(org, approval.id, content, seconds(T0, 60)), { ok: false, reason: "expired" });
});

test("de duas decisões simultâneas, uma vale", async () => {
  const org = db.forOrganization(newOrganization());
  const approval = await ask(org);
  const decide = (decision: "approved" | "denied") => org((q) => decideApproval(q, { id: approval.id, content_hash: approval.content_hash, decision, decided_by: "pessoa:1", now: T0 }));
  const results = await Promise.all([decide("approved"), decide("denied"), decide("approved"), decide("denied")]);
  assert.equal(results.filter((result) => result.ok).length, 1);
});

test("a decisão vale para o conteúdo que a pessoa viu, e quem pede não aprova", async () => {
  const org = db.forOrganization(newOrganization());
  const approval = await ask(org);
  assert.deepEqual(await org((q) => decideApproval(q, { id: approval.id, content_hash: "sha256:outro", decision: "approved", decided_by: "pessoa:1", now: T0 })), { ok: false, reason: "content_changed" });
  await assert.rejects(org((q) => decideApproval(q, { id: approval.id, content_hash: approval.content_hash, decision: "approved", decided_by: "agente:vendas", now: T0 })), { code: "forbidden" });
});

test("o conteúdo volta inteiro, e o que não cabe é recusado em vez de cortado", async () => {
  const org = db.forOrganization(newOrganization());
  const long = "x".repeat(15_000);
  const approval = await org((q) => requestApproval(q, { action, content: long, requested_by: "a", expires_in_seconds: 60 }));
  assert.deepEqual(JSON.parse(approval.content), { action, content: long });
  await assert.rejects(org((q) => requestApproval(q, { action, content: "x".repeat(20_000), requested_by: "a", expires_in_seconds: 60 })), { code: "invalid_request" });
});

test("o banco não deixa trocar o conteúdo, esticar o prazo nem nascer aprovado", async () => {
  const org = db.forOrganization(newOrganization());
  await ask(org);
  for (const sql of [
    "update autonomy.approvals set content = '{}'",
    "update autonomy.approvals set content_hash = 'x'",
    "update autonomy.approvals set expires_at = now() + interval '1 year'",
    "insert into autonomy.approvals (action, content, content_hash, requested_by, correlation_id, expires_at, state) values ('a', '1', 'h', 'x', gen_random_uuid(), now() + interval '1 day', 'approved')",
    "delete from autonomy.approvals",
  ]) {
    await assert.rejects(org((q) => q(sql)), { code: "42501" }, sql);
  }
});

test("decisão e uso não voltam atrás, nem com update à mão", async () => {
  const org = db.forOrganization(newOrganization());
  const change = (id: string, set: string) => org((q) => q(`update autonomy.approvals set ${set} where id = $1`, [id]));
  const denied = await ask(org);
  await org((q) => decideApproval(q, { id: denied.id, content_hash: denied.content_hash, decision: "denied", decided_by: "pessoa:1", now: T0 }));
  await assert.rejects(change(denied.id, "state = 'approved'"), { code: "55000" });
  const used = await ask(org);
  await assert.rejects(change(used.id, "state = 'approved', decided_at = now(), decided_by = requested_by"), { code: "23514" }, "quem pede não aprova");
  await approve(org, used);
  await assert.rejects(change(used.id, "state = 'pending'"), { code: "55000" });
  await assert.rejects(change(used.id, "decided_by = 'pessoa:2'"), { code: "55000" });
  await consume(org, used.id);
  await assert.rejects(change(used.id, "consumed_at = null, consumed_by = null"), { code: "55000" });
});

test("sem filtro na consulta, o banco ainda esconde a aprovação de outra organização", async () => {
  await ask(db.forOrganization(newOrganization()));
  assert.equal((await db.forOrganization(newOrganization())((q) => q("select 1 from autonomy.approvals"))).rows.length, 0);
});

test("a fila mostra só o que ainda pode ser decidido", async () => {
  const org = db.forOrganization(newOrganization());
  await ask(org);
  assert.equal((await org((q) => listPendingApprovals(q, { now: seconds(T0, 59) }))).length, 1);
  assert.equal((await org((q) => listPendingApprovals(q, { now: seconds(T0, 60) }))).length, 0);
  assert.deepEqual((await org((q) => expireApprovals(q, { now: seconds(T0, 60) }))).map((row) => row.state), ["expired"]);
});

test("uma organização não decide nem gasta aprovação de outra", async () => {
  const [a, b] = [db.forOrganization(newOrganization()), db.forOrganization(newOrganization())];
  const approval = await ask(a);
  assert.deepEqual(await approve(b, approval), { ok: false, reason: "not_found" });
  await approve(a, approval);
  assert.deepEqual(await consume(b, approval.id), { ok: false, reason: "not_found" });
});
