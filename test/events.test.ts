import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { causedBy, readEvents, recordEvent } from "../src/events.ts";
import { createTestDb, newOrganization, type TestDb } from "./db.ts";

let db: TestDb;
before(async () => {
  db = await createTestDb(["events"]);
});
after(() => db.close());

test("a cadeia guarda correlação, causa e saltos", async () => {
  const org = db.forOrganization(newOrganization());
  const first = await org((q) => recordEvent(q, { type: "pedido.criado", hop: 2 }));
  const second = await org((q) => recordEvent(q, { type: "pedido.pago", ...causedBy(first.event) }));
  assert.equal(second.event.correlation_id, first.event.correlation_id);
  assert.equal(second.event.causation_id, first.event.id);
  assert.equal(second.event.hop, 2);
  const chain = await org((q) => readEvents(q, { correlation_id: first.event.correlation_id }));
  assert.deepEqual(chain.map((event) => event.type), ["pedido.criado", "pedido.pago"]);
  assert.deepEqual(await org((q) => readEvents(q, { after: chain[0]!.position })).then((rows) => rows.map((row) => row.id)), [second.event.id]);
});

test("a aplicação não altera nem apaga evento: falta a permissão", async () => {
  const org = db.forOrganization(newOrganization());
  await org((q) => recordEvent(q, { type: "fato" }));
  for (const sql of ["update autonomy.events set type = 'outro'", "delete from autonomy.events", "truncate autonomy.events"]) {
    await assert.rejects(org((q) => q(sql)), { code: "42501" }, sql);
    await assert.rejects(db.system((q) => q(sql)), { code: "42501" }, sql);
  }
});

test("o evento some se o fato foi desfeito", async () => {
  const org = db.forOrganization(newOrganization());
  await assert.rejects(org(async (q) => {
    await recordEvent(q, { type: "fato" });
    throw new Error("desfeito");
  }), /desfeito/);
  assert.equal((await org((q) => readEvents(q))).length, 0);
});

test("acima do teto de saltos o evento é recusado", async () => {
  const org = db.forOrganization(newOrganization());
  await org((q) => recordEvent(q, { type: "no.teto", hop: 8 }));
  await assert.rejects(org((q) => recordEvent(q, { type: "volta", hop: 9 })), { code: "hop_limit_exceeded" });
});

test("o mesmo evento de fora entra uma vez, mesmo em duas conexões ao mesmo tempo", async () => {
  const org = db.forOrganization(newOrganization());
  const incoming = { type: "fora", source: "urn:outro", id: randomUUID() };
  const results = await Promise.all(Array.from({ length: 8 }, () => org((q) => recordEvent(q, incoming))));
  assert.equal(results.filter((result) => result.recorded).length, 1);
  assert.equal(new Set(results.map((result) => result.event.position)).size, 1);
  assert.equal((await org((q) => recordEvent(q, { ...incoming, source: "urn:terceiro" }))).recorded, true);
});

test("uma organização não vê nem grava evento de outra", async () => {
  const [a, b] = [newOrganization(), newOrganization()];
  await db.forOrganization(a)((q) => recordEvent(q, { type: "de.a" }));
  assert.equal((await db.forOrganization(b)((q) => q("select * from autonomy.events"))).rows.length, 0);
  await assert.rejects(db.forOrganization(b)((q) => q("insert into autonomy.events (organization_id, type, correlation_id) values ($1, 'x', gen_random_uuid())", [a])), { code: "42501" });
});
