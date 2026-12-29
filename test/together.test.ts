import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { consumeApproval, decideApproval, listPendingApprovals, requestApproval } from "../src/approvals.ts";
import { getBudget, reserveBudget, setBudget, settleBudget } from "../src/budget.ts";
import { readEvents, recordEvent } from "../src/events.ts";
import { getExecution, provideInput, submitExecution } from "../src/executions.ts";
import { AutonomyError, contentHash, type Transact } from "../src/shared.ts";
import { workOnce, type Handler } from "../src/worker.ts";
import { createTestDb, newOrganization, seconds, type Module, type TestDb } from "./db.ts";

const MODULES: Module[] = ["events", "budget", "approvals", "executions", "effects"];
let db: TestDb;
before(async () => {
  db = await createTestDb(MODULES);
  await db.admin(read("../sql/executions-events.sql"));
});
after(() => db.close());

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

test("cada módulo só importa o que é comum, e cada SQL traz o mesmo preâmbulo", () => {
  const preambles = new Set(MODULES.map((module) => read(`../sql/${module}.sql`).match(/-- \[preâmbulo\][\s\S]*-- \[fim do preâmbulo\]/)?.[0]));
  assert.equal(preambles.size, 1);
  assert.ok(!preambles.has(undefined));
  for (const module of MODULES) {
    assert.deepEqual([...read(`../src/${module}.ts`).matchAll(/from "([^"]+)"/g)].map((match) => match[1]), ["./shared.ts"], module);
    const tables = [...read(`../sql/${module}.sql`).matchAll(/create table autonomy\.(\w+)/g)].map((match) => match[1]);
    const used = [...read(`../src/${module}.ts`).matchAll(/(?:from|into|update|join) autonomy\.(\w+)/g)].map((match) => match[1]);
    assert.deepEqual(used.filter((table) => !tables.includes(table)), [], module);
  }
});

test("o conteúdo que o JSON trocaria em silêncio é recusado", () => {
  for (const value of [Number.NaN, { a: Infinity }, "a\u0000b", undefined]) assert.throws(() => contentHash(value), { code: "invalid_request" });
  assert.equal(contentHash({ b: [1, { d: 1, c: 2 }], a: 1 }), contentHash({ a: 1, b: [1, { c: 2, d: 1 }] }));
});

test("pedir, aprovar, reservar, publicar uma vez e registrar", async () => {
  const org: Transact = db.forOrganization(newOrganization());
  const budget = { scope: "mes", unit: "usd_cents" };
  const published: unknown[] = [];
  const publish: Handler = async (ctx) => {
    const action = "video.publicar";
    const content = { video: "v1", canal: "principal" };
    const approvalId = await ctx.tx("pedir", (q) =>
      requestApproval(q, { action, content, requested_by: ctx.execution.agent, expires_in_seconds: 3600, correlation_id: ctx.execution.correlation_id }).then((approval) => approval.id));
    const answer = await ctx.waitFor("decisao", { deadline_seconds: 3600 });
    if (!answer.answered) return ctx.cancel("ninguém respondeu", { needs_person: true });
    // A aprovação é gasta e o valor é reservado juntos, e antes do efeito.
    await ctx.tx("autorizar", async (q) => {
      const consumed = await consumeApproval(q, { id: approvalId, action, content, consumed_by: ctx.execution.id });
      if (!consumed.ok) throw new AutonomyError("approval_denied", consumed.reason);
      const reserved = await reserveBudget(q, { ...budget, key: ctx.execution.id, amount: 30 });
      if (!reserved.ok) throw new AutonomyError("budget_exceeded", reserved.reason);
    });
    const done = await ctx.effect("publicar", {
      body: content,
      send: async ({ body }) => {
        published.push(body);
        if (published.length === 1) throw new Error("a resposta se perdeu");
        return { outcome: "applied" };
      },
      key_ttl_seconds: 86_400,
      on_applied: async (q) => {
        await settleBudget(q, { ...budget, key: ctx.execution.id, spent: 25 });
        await recordEvent(q, { type: "video.publicado", subject: content.video, correlation_id: ctx.execution.correlation_id, causation_id: ctx.execution.id });
      },
    });
    if (done.outcome !== "applied") throw new AutonomyError("publish_refused", done.reason);
    return "publicado";
  };
  // Sem `after`, vale o relógio do banco: o deste processo corta os microssegundos e pode ficar atrás dele.
  const work = (after = 0) => workOnce({ system: db.system, forOrganization: db.forOrganization, handlers: { publicar: publish }, ...(after > 0 && { now: () => seconds(new Date(), after) }) });

  await org((q) => setBudget(q, { ...budget, limit: 100 }));
  const { execution } = await org((q) => submitExecution(q, { kind: "publicar", agent: "editor", goal: "publicar o vídeo" }));
  assert.equal((await work())?.state, "input_required");
  const [approval] = await org((q) => listPendingApprovals(q));
  await org(async (q) => {
    await decideApproval(q, { id: approval!.id, content_hash: approval!.content_hash, decision: "approved", decided_by: "pessoa:1" });
    await provideInput(q, { execution_id: execution.id, name: "decisao", value: { decision: "approved" } });
  });
  // Perdida a resposta, a execução não diz que publicou: volta à fila e repete com a mesma chave.
  assert.equal((await work())?.state, "submitted");
  assert.equal((await org((q) => getExecution(q, execution.id)))?.outcome, "unknown");
  assert.equal((await work(11))?.state, "completed");
  assert.deepEqual(published, Array(2).fill({ video: "v1", canal: "principal" }));
  assert.deepEqual(await org((q) => getBudget(q, budget)).then((left) => [left?.spent, left?.reserved]), [25, 0]);
  assert.deepEqual((await org((q) => readEvents(q, { correlation_id: execution.correlation_id }))).map((event) => event.type), ["video.publicado", "execution.completed"]);
});
