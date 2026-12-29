// Os cenários de cenarios.json, com o mesmo ID. Rode com `npm run evaluate`.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { cancelExecution, claimExecution, completeExecution, consumeApproval, getExecution, listPendingItems, listUnknownEffects, readEvents, spawnChild, submitExecution, workOnce, type Handler } from "../src/index.ts";
import { CONTEXT, ERROR, RECEIPT, sign, type Json } from "../examples/estudio-audiovisual/common/protocol.ts";
import { cancelOrder, Forbidden } from "../examples/estudio-audiovisual/estudio/estudio.ts";
import { until } from "../examples/estudio-audiovisual/world.ts";
import { contextOf, eventOf, PERSON, setup, video, type World } from "./setup.ts";

let world: World;
before(async () => {
  world = await setup();
});
beforeEach(() => world.reset());
after(() => world.close());

const HOUR = 3600;
const TERMINAL = ["completed", "failed", "canceled", "rejected"];
const kindsOf = () => world.provider.requests.map((request) => request.kind);
const errorOf = (result: Json) => (result._meta?.[RECEIPT]?.error ?? result._meta?.[ERROR])?.code;
const send = (event: Json, secret: string, linkId: string) => {
  const body = JSON.stringify(event);
  return fetch(`${world.url}/events/${linkId}`, { method: "POST", headers: sign(secret, event.id, body), body }).then((response) => response.status);
};
/** Espera sem lançar: quem julga é a asserção seguinte. */
const wait = <T>(read: () => Promise<T | false | undefined>, ms = 15_000) => until("", read, ms).catch(() => undefined);

test("C01 autonomia básica", async () => {
  await world.order();
  await world.drain();
  assert.equal(await world.count("estudio.deliveries"), 0);
  const approval = await world.pendingApproval();
  assert.ok(approval, "o estúdio chegou sozinho até a pergunta à pessoa");
  await world.decide(approval, "approved");
  await world.drain();
  const [delivery] = await world.rows("select content from estudio.deliveries");
  assert.deepEqual(delivery.content, JSON.parse(approval.content).content);
  const agents = await world.rows("select distinct agent from autonomy.executions where state = 'completed' order by agent");
  assert.deepEqual(agents.map((row) => row.agent), ["direcao", "edicao", "narrativa", "recursos_visuais"]);
});

test("C02 próximo passo", async () => {
  const during: string[] = [];
  world.provider.onEffect = async () => {
    during.push((await world.rows("select next_step from autonomy.executions where state = 'working'"))[0].next_step);
  };
  const { id } = await world.order();
  await world.drain();
  assert.deepEqual(during, ["effect:narracao", "effect:imagem-1", "effect:imagem-2", "effect:imagem-3", "effect:montagem"]);
  const live = await world.rows("select id, next_step, waiting_for, run_at from autonomy.executions where state in ('submitted', 'working', 'input_required')");
  assert.deepEqual(live.map((row) => [row.id, row.next_step, row.waiting_for]), [[id, "input:aprovacao-v1", "input:aprovacao-v1"]]);
  assert.ok(Math.abs(live[0].run_at.getTime() - Date.now() - 24 * HOUR * 1000) < 60_000, "a espera tem prazo");
  await assert.rejects(world.db.admin("update autonomy.executions set next_step = null where id = $1", [id]), { code: "23514" });
});

test("C03 encerramento explícito", async () => {
  const { id } = await world.deliver();
  const all = await world.rows("select state, outcome, finished_at, next_step, result from autonomy.executions");
  assert.equal(all.length, 4);
  for (const one of all) assert.ok(one.state === "completed" && one.outcome === "applied" && one.finished_at && one.next_step === null && one.result, JSON.stringify(one));
  await assert.rejects(world.db.admin("update autonomy.executions set state = 'submitted', next_step = 'plano', run_at = now(), finished_at = null where id = $1", [id]), { code: "55000" });
});

test("C04 reinício", async () => {
  const running = await world.process();
  world.provider.onEffect = async () => {
    if (world.provider.requests.filter((request) => request.kind === "image").length === 2) await running.kill();
  };
  await world.order();
  await wait(async () => running.child.signalCode === "SIGKILL");
  assert.equal(running.child.signalCode, "SIGKILL");
  world.provider.onEffect = undefined;
  const before = await world.rows("select execution_id, name, created_at from autonomy.execution_steps order by created_at, name");
  assert.ok(before.some((step) => step.name === "effect:imagem-1") && !before.some((step) => step.name === "effect:imagem-2"));

  for (let turn = 0; turn < 3; turn += 1) {
    await world.drain();
    world.advance(20);
  }
  assert.ok(await world.pendingApproval(), "outro processo levou o trabalho até a aprovação");
  assert.equal((await world.execution("visuais")).attempts, 2);
  assert.deepEqual((await world.rows("select execution_id, name, created_at from autonomy.execution_steps order by created_at, name")).slice(0, before.length), before);
  assert.deepEqual(kindsOf().sort(), ["edit", "image", "image", "image", "narration"]);
});

test("C05 evento duplicado", async () => {
  const { mural, estudio } = await world.linkPeer();
  const event = eventOf(mural.source);
  const statuses = await Promise.all([send(event, mural.event_secret, estudio.link_id), send(event, mural.event_secret, estudio.link_id)]);
  statuses.push(await send(event, mural.event_secret, estudio.link_id));
  assert.ok(statuses.every((status) => status >= 200 && status < 300), statuses.join());
  assert.equal(await world.count("autonomy.executions where kind = 'retorno'"), 1);
  await world.drain();
  assert.equal(await world.count("estudio.returns"), 1);
});

test("C06 comando duplicado", async () => {
  const { call, posts } = await world.linkPeer();
  const args = video();
  const context = contextOf();
  const ask = () => call("mural_publish", args, { meta: { [CONTEXT]: context }, headers: { "idempotency-key": context.idempotency_key } });
  const receipts = [...(await Promise.all([ask(), ask()])), await ask()].map((result) => result._meta[RECEIPT]);
  assert.equal((await posts()).length, 1);
  assert.deepEqual(receipts.map((receipt) => receipt.outcome), ["applied", "applied", "applied"]);
  assert.equal(new Set(receipts.map((receipt) => receipt.receipt_id)).size, 1);
  assert.equal(receipts.filter((receipt) => !receipt.deduplicated).length, 1);

  const twice = await Promise.all([world.order({ order_id: "o-mesmo" }), world.order({ order_id: "o-mesmo" })]);
  assert.equal(twice[0].id, twice[1].id);
  assert.equal(await world.count("autonomy.executions where kind = 'pedido'"), 1);
});

test("C07 resposta perdida após efeito", async () => {
  const { network, posts } = await world.linkPeer();
  // Some a resposta da ação e também a da primeira consulta.
  network.lose.push("mural_publish", "desklabs_get_receipt");
  await world.deliver();
  assert.equal((await posts()).length, 1, "o efeito aconteceu do outro lado");
  const uncertain = await world.execution("publicar");
  assert.deepEqual([uncertain.state, uncertain.outcome], ["submitted", "unknown"]);
  assert.equal((await world.org((q) => listUnknownEffects(q))).length, 1);

  world.advance(15);
  await world.drain();
  const [effect] = await world.rows("select outcome, resolved_by, attempts from autonomy.effects where operation like '%/publicar'");
  assert.deepEqual(effect, { outcome: "applied", resolved_by: "query", attempts: 1 });
  assert.equal((await world.execution("publicar")).state, "completed");
  assert.equal(network.calls.filter((tool) => tool === "mural_publish").length, 1);
  assert.equal((await posts()).length, 1);
});

test("C08 indisponibilidade temporária", async () => {
  world.provider.faults.push("unavailable", "unavailable");
  await world.order();
  await world.drain();
  for (const kind of ["narrativa", "visuais"]) {
    const waiting = await world.execution(kind);
    assert.deepEqual([waiting.state, waiting.attempts], ["submitted", 1], kind);
    assert.match(waiting.error, /unavailable/);
    assert.ok(waiting.run_at > new Date(), "espera antes de tentar de novo");
  }
  world.advance(15);
  await world.drain();
  assert.ok(await world.pendingApproval());
  assert.equal(world.provider.jobs.size, 5);
  assert.equal((await world.org((q) => listPendingItems(q))).length, 0);
});

test("C09 falha definitiva", async () => {
  world.provider.faults.push(null, "refused");
  await world.order();
  await world.drain();
  const failed = await world.execution("visuais");
  assert.deepEqual([failed.state, failed.outcome, failed.attempts], ["failed", "not_applied", 1]);
  const order = await world.execution("pedido");
  assert.equal(order.state, "failed");
  const pending = await world.org((q) => listPendingItems(q));
  assert.deepEqual(pending.map((item) => item.execution_id).sort(), [failed.id, order.id].sort());
  assert.match(pending.find((item) => item.execution_id === order.id)!.reason, /recursos_visuais: failed, imagem-1: o provedor recusou/);
  world.advance(HOUR);
  await world.drain();
  assert.deepEqual(kindsOf(), ["narration", "image"], "não insiste no que foi recusado");
  assert.equal(await world.count("autonomy.budget_reservations where key like '%/imagem-1' and state = 'released'"), 1);
});

test("C10 recuperação de tarefa", async () => {
  await world.order();
  const work = { system: world.deps.system, forOrganization: world.deps.forOrganization, now: world.deps.now! };
  // Um trabalhador pega a tarefa e some sem morrer.
  const { agentsOf } = await import("../examples/estudio-audiovisual/estudio/agents.ts");
  await workOnce({ ...work, handlers: agentsOf(world.deps) });
  const ghost = await world.deps.system((q) => claimExecution(q, { kinds: ["visuais"], lease_seconds: 30, max_run_seconds: 900, now: world.deps.now!() }));
  world.advance(31);
  await world.drain();
  world.advance(15);
  let late: unknown;
  world.provider.onEffect = async (job) => {
    if (job.kind !== "image" || late) return;
    // O sumido volta no meio do trabalho do outro.
    late = await world.org((q) => completeExecution(q, { id: ghost!.id, token: ghost!.lease_token! }, { result: ["falsa"] })).then(() => "gravou", (error) => error.code);
  };
  await world.drain();
  assert.equal(late, "lease_lost");
  const recovered = await world.execution("visuais");
  assert.deepEqual([recovered.state, recovered.attempts, recovered.result.length], ["completed", 2, 3]);
  assert.ok(await world.pendingApproval());
});

test("C11 tentativas com limite", async () => {
  world.provider.always = "unavailable";
  await world.order();
  for (let turn = 0; turn < 10; turn += 1) {
    await world.drain();
    world.advance(60);
  }
  assert.deepEqual(kindsOf().sort(), ["image", "image", "image", "narration", "narration", "narration"]);
  for (const kind of ["narrativa", "visuais", "pedido"]) assert.equal((await world.execution(kind)).state, "failed", kind);
  assert.equal((await world.org((q) => listPendingItems(q))).length, 3);
});

test("C12 orçamento", async () => {
  world.provider.prices.image = 50; // o provedor cobra mais que a tabela
  await world.order();
  await world.drain();
  assert.deepEqual(kindsOf(), ["narration", "image", "image"], "a terceira imagem não cabe na fatia e não é pedida");
  assert.match((await world.execution("visuais")).error, /restam 0 centavos/);
  const [slice] = await world.rows("select b.limit_amount::int as limite, b.spent::int as gasto from autonomy.budgets b join autonomy.executions e on b.scope = 'execucao/' || e.id where e.kind = 'visuais'");
  assert.deepEqual(slice, { limite: 90, gasto: 100 }, "o gasto real fica registrado, mesmo acima do limite");

  await world.order({ budget: 100 });
  await world.drain();
  assert.match((await world.execution("pedido")).error, /slice of 90 is above the 80 left/);
  assert.equal(world.provider.requests.length, 3, "sem orçamento para o plano, nada é gasto");
});

test("C13 autoridade", async () => {
  await world.order();
  await world.drain();
  const approval = (await world.pendingApproval())!;
  await assert.rejects(world.decide(approval, "approved", { person: "pessoa:visitante" }), Forbidden);
  await world.db.admin("insert into estudio.approvers (organization_id, person) values ($1, 'direcao')", [world.organization]);
  await assert.rejects(world.decide(approval, "approved", { person: "direcao" }), { code: "forbidden" }, "quem pede não aprova");
  assert.equal((await world.pendingApproval())?.id, approval.id);

  // Do outro lado: a credencial não alcança a ação, e dizer que alguém aprovou não muda nada.
  const { call, posts } = await world.linkPeer(["posts.published"]);
  const refused = await call("mural_publish", { ...video(), approved: true }, { meta: { [CONTEXT]: { ...contextOf(), approval: { state: "approved" } } } });
  assert.equal(errorOf(refused), "forbidden");
  assert.equal((await posts()).length, 0);
});

test("C14 aprovação", async () => {
  await world.order();
  await world.drain();
  const tampered = (await world.pendingApproval())!;
  assert.equal(await world.count("estudio.deliveries"), 0, "sem aprovação não há entrega");
  await world.decide(tampered, "approved");
  // Entre a decisão e a entrega, o conteúdo muda.
  await world.db.admin(`update autonomy.execution_steps set output = replace(output::text, '"seconds": 45', '"seconds": 44')::jsonb where name = 'children:edicao-v1'`);
  await world.drain();
  assert.equal(await world.count("estudio.deliveries"), 0, "o que se entrega é o que foi aprovado");
  assert.match((await world.execution("pedido")).error, /content_changed/);

  await world.deliver();
  const [delivered] = await world.rows("select d.content, a.id, a.content as approved, a.consumed_at from estudio.deliveries d join autonomy.approvals a on a.id = d.approval_id");
  const { action, content } = JSON.parse(delivered.approved);
  assert.deepEqual(delivered.content, content);
  assert.ok(delivered.consumed_at);
  assert.deepEqual(await world.org((q) => consumeApproval(q, { id: delivered.id, action, content, consumed_by: "de-novo" })), { ok: false, reason: "already_consumed" });
});

test("C15 aprovação expirada", async () => {
  await world.order();
  await world.drain();
  const approval = (await world.pendingApproval())!;
  world.advance(24 * HOUR + 1);
  assert.deepEqual(await world.decide(approval, "approved"), { ok: false, reason: "expired" });
  await world.drain();
  const order = await world.execution("pedido");
  assert.deepEqual([order.state, order.outcome], ["canceled", "not_applied"], "encerrado por regra, e não por defeito");
  assert.match(order.error, /silêncio é não/);
  assert.equal(await world.count("estudio.deliveries"), 0);
  assert.equal((await world.org((q) => listPendingItems(q))).length, 1);
});

test("C16 aprovação recusada", async () => {
  await world.order();
  await world.drain();
  const approval = (await world.pendingApproval())!;
  await world.decide(approval, "denied");
  await world.drain();
  const order = await world.execution("pedido");
  assert.deepEqual([order.state, order.outcome], ["canceled", "not_applied"]);
  assert.equal(await world.count("estudio.deliveries"), 0);
  assert.deepEqual(await world.decide(approval, "approved"), { ok: false, reason: "denied" });
  assert.equal((await world.org((q) => listPendingItems(q))).length, 0, "a pessoa já sabe");
});

test("C17 retomada após decisão", async () => {
  await world.order();
  await world.drain();
  const steps = () => world.rows("select execution_id, name, created_at from autonomy.execution_steps where name not like 'input:%' order by created_at, name");
  const before = await steps();
  // Ninguém trabalha quando a pessoa decide. Depois, outro processo sobe e só termina o que falta.
  await world.decide((await world.pendingApproval())!, "approved");
  await world.process();
  const order = await wait(async () => world.execution("pedido").then((execution) => TERMINAL.includes(execution.state) && execution));
  assert.equal(order?.state, "completed");
  assert.equal(await world.count("estudio.deliveries"), 1);
  assert.equal(world.provider.requests.length, 5);
  assert.deepEqual((await steps()).slice(0, before.length), before);
});

test("C18 cancelamento", async () => {
  const { id } = await world.order();
  world.provider.onEffect = async (job) => {
    if (job.kind === "image") await cancelOrder(world.deps, world.organization, id);
  };
  await world.drain();
  world.advance(HOUR);
  await world.drain();
  assert.deepEqual(kindsOf(), ["narration", "image"], "quem estava trabalhando parou no passo seguinte");
  assert.deepEqual([(await world.execution("pedido")).state, (await world.execution("visuais")).state], ["canceled", "canceled"]);
  assert.equal(await world.count("autonomy.executions where state in ('submitted', 'working', 'input_required')"), 0);
  assert.equal(await world.count("estudio.deliveries"), 0);
});

test("C19 delegação", async () => {
  const { id, correlation_id } = await world.deliver();
  const parts = await world.rows("select agent, goal, correlation_id, causation_id, lineage, budget_limit::int as cents, result from autonomy.executions where parent_id = $1 order by created_at", [id]);
  assert.deepEqual(parts.map((part) => [part.agent, part.cents]), [["narrativa", 20], ["recursos_visuais", 90], ["edicao", 40]]);
  for (const part of parts) {
    assert.ok(part.goal);
    assert.deepEqual([part.correlation_id, part.causation_id, part.lineage], [correlation_id, id, ["direcao"]]);
  }
  const [{ content }] = await world.rows("select content from estudio.deliveries");
  assert.deepEqual([content.narration, content.images, content.cut], [parts[0].result, parts[1].result, parts[2].result.asset_id]);
  const [budget] = await world.rows("select spent::int, reserved::int from autonomy.budgets where scope = $1", [`execucao/${id}`]);
  assert.deepEqual(budget, { spent: 150, reserved: 0 });
});

/** Cada agente passa o trabalho ao próximo da lista. */
const chain: Handler = async (ctx) => {
  const [next, ...rest] = ctx.execution.input.next as string[];
  if (!next) return;
  await ctx.tx("delegar", (q) => spawnChild(q, ctx.lease, { kind: "cadeia", agent: next, goal: "passar adiante", input: { next: rest }, now: world.deps.now!() }).then((child) => child.id));
  await ctx.waitForChildren("seguinte", { deadline_seconds: HOUR });
};
async function runChain(agent: string, next: string[]): Promise<any[]> {
  await world.org((q) => submitExecution(q, { kind: "cadeia", agent, goal: "passar adiante", input: { next }, now: world.deps.now!() }));
  while (await workOnce({ system: world.deps.system, forOrganization: world.deps.forOrganization, handlers: { cadeia: chain }, now: world.deps.now! }));
  return world.rows("select agent, state, error, attempts from autonomy.executions order by depth");
}

test("C20 limite de delegações", async () => {
  const all = await runChain("a", ["b", "c", "d", "e", "f"]);
  assert.deepEqual(all.map((one) => one.agent), ["a", "b", "c", "d"], "três níveis abaixo do primeiro, e nenhum a mais");
  assert.deepEqual([all[3].state, all[3].error, all[3].attempts], ["failed", "delegation deeper than 3", 1]);
});

test("C21 ciclos", async () => {
  const all = await runChain("a", ["b", "a", "b"]);
  assert.deepEqual(all.map((one) => one.agent), ["a", "b"]);
  assert.match(all[1].error, /agent a is already in the chain a > b/);

  const { call, posts } = await world.linkPeer();
  const far = await call("mural_publish", video(), { meta: { [CONTEXT]: contextOf({ hop: 6 }) } });
  assert.equal(errorOf(far), "hop_limit_exceeded", "a volta entre produtos também tem teto");
  assert.equal((await posts()).length, 0);
});

test("C22 isolamento entre organizações", async () => {
  const { network, mural } = await world.linkPeer();
  const { id } = await world.deliver();
  const other = await world.newOrganization();
  const asOther = world.db.forOrganization(other);
  for (const table of ["autonomy.executions", "autonomy.execution_steps", "autonomy.effects", "autonomy.approvals", "autonomy.budgets", "autonomy.budget_reservations", "autonomy.events", "estudio.deliveries", "estudio.links"]) {
    assert.ok((await world.count(table)) > 0, `${table} tem o que esconder`);
    assert.equal((await asOther((q) => q(`select count(*)::int as n from ${table}`))).rows[0].n, 0, table);
  }
  assert.equal(await asOther((q) => getExecution(q, id)), null);
  assert.equal(await asOther((q) => cancelExecution(q, id)), null);

  // No Mural, a credencial de outra organização não acha o recibo, mesmo sabendo a chave.
  const [{ idempotency_key }] = await world.rows("select idempotency_key from autonomy.effects where operation like '%/publicar'");
  const own = await world.linkPeer(undefined, other);
  assert.equal((await own.call("desklabs_get_receipt", { idempotency_key })).structuredContent.found, false);
  assert.ok(network.calls.includes("mural_publish") && mural.token);
});

test("C23 isolamento de memória", async () => {
  const other = await world.newOrganization();
  await world.order();
  await world.drain();
  await world.decide((await world.pendingApproval())!, "denied", { note: "mais curto" });
  const secondsFor = async (organization: string) => {
    await world.order({ organization });
    await world.drain();
    const [plan] = await world.rows("select data from autonomy.events where organization_id = $1 and type = 'estudio.plano.feito' order by position desc limit 1", [organization]);
    return [plan.data.seconds, plan.data.from_memory];
  };
  assert.deepEqual(await secondsFor(world.organization), [30, true]);
  assert.deepEqual(await secondsFor(other), [45, false], "o que uma organização ensinou não chega à outra");
});

test("C24 correlação entre produtos", async () => {
  const peer = await world.linkPeer();
  const { id, correlation_id } = await world.deliver();
  await wait(async () => (await world.count("autonomy.executions where kind = 'retorno'")) > 0);
  await world.drain();
  const [post] = await peer.posts();
  const [effect] = await world.rows("select idempotency_key, receipt from autonomy.effects where operation like '%/publicar'");
  const [event] = await world.rows("select * from autonomy.events where source = $1", [peer.mural.source]);
  const publish = await world.execution("publicar");
  const back = await world.execution("retorno");
  assert.ok(event && back, "o evento voltou");
  assert.deepEqual([publish.correlation_id, post.correlation_id, effect.receipt.correlation_id, event.correlation_id, back.correlation_id], Array(5).fill(correlation_id));
  assert.deepEqual([publish.causation_id, event.causation_id, back.causation_id], [id, effect.idempotency_key, event.id], "cada passo aponta quem o causou");
  assert.deepEqual([publish.hop, event.hop, back.hop], [0, 1, 2]);
  assert.equal(event.subject, post.id);
});

test("C25 compatibilidade de versões", async () => {
  const { call, posts } = await world.linkPeer();
  const publish = (version: string) => call("mural_publish", video(), { meta: { [CONTEXT]: contextOf({ protocol_version: version }) } });
  assert.equal((await publish("0.1.9"))._meta[RECEIPT]?.outcome, "applied", "a mesma linha conversa");
  assert.equal(errorOf(await publish("0.2.0")), "unsupported_version");
  assert.equal((await posts()).length, 1);
  assert.equal((await call("mural_publish", video())).isError, undefined, "quem é anterior ao protocolo continua atendido");

  // Agora o estúdio encontra um par que só fala uma linha futura.
  const called: string[] = [];
  world.deps.connect = () => async (name) => {
    called.push(name);
    return { structuredContent: { protocol: { version: "0.2.0", compatible: ["0.2.0"], profiles: [] }, capabilities: [] } };
  };
  await world.deliver();
  const stopped = await world.execution("publicar");
  assert.deepEqual([stopped.state, stopped.outcome, called], ["failed", "not_applied", ["desklabs_get_manifest"]]);
  assert.equal(await world.count("estudio.deliveries"), 1);
});

test("C26 evento desconhecido", async () => {
  const { mural, estudio } = await world.linkPeer();
  const future = eventOf(mural.source, { type: "desklabs.mural.post.viewed.v1", dataschema: "urn:desklabs:protocol:0.1:event.mural.post.viewed.v1", data: { views: 3 } });
  assert.equal(await send(future, mural.event_secret, estudio.link_id), 202);
  assert.equal(await world.count("autonomy.executions"), 0, "ninguém reage");
  const kept = await world.org((q) => readEvents(q, { correlation_id: future.correlationid }));
  assert.deepEqual(kept.map((event) => event.type), [future.type, "estudio.evento.ignorado"], "fica registrado");

  const known = eventOf(mural.source, { futureattribute: "x" });
  known.data.future_field = { a: 1 };
  assert.equal(await send(known, mural.event_secret, estudio.link_id), 202);
  assert.equal(await world.count("autonomy.executions where kind = 'retorno'"), 1, "campo a mais não atrapalha");
});

test("C27 capacidade indisponível", async () => {
  const { network, posts } = await world.linkPeer(["posts.published"]);
  await world.deliver();
  const publish = await world.execution("publicar");
  assert.deepEqual(network.calls, ["desklabs_get_manifest"], "não tenta o que o outro não oferece");
  assert.deepEqual([publish.state, publish.outcome, publish.attempts], ["failed", "not_applied", 1]);
  const [pending] = await world.org((q) => listPendingItems(q));
  assert.match(pending!.reason, /não oferece mural_publish/);
  assert.equal(await world.count("estudio.deliveries"), 1);
  assert.equal((await posts()).length, 0);
});

test("C28 auditoria", async () => {
  await world.linkPeer();
  const { id, correlation_id } = await world.deliver();
  await wait(async () => (await world.count("autonomy.executions where kind = 'retorno'")) > 0);
  await world.drain();
  const story = await world.org((q) => readEvents(q, { correlation_id }));
  for (const type of ["pedido.recebido", "plano.feito", "parte.delegada", "midia.gerada", "versao.revisada", "aprovacao.pedida", "aprovacao.decidida", "video.entregue", "publicacao.confirmada", "retorno.registrado"]) {
    assert.ok(story.some((event) => event.type === `estudio.${type}`), `falta ${type}`);
  }
  const ends = story.filter((event) => event.type === "execution.completed").map((event) => [(event.data as Json).kind, (event.data as Json).agent_version]);
  assert.deepEqual(ends.sort(), [["edicao", "1"], ["narrativa", "1"], ["pedido", "1"], ["publicar", "1"], ["retorno", "1"], ["visuais", "1"]], "todo fim fica registrado, com a versão do agente");
  const known = new Set((await world.rows("select id from autonomy.executions union select id from autonomy.events union select idempotency_key from autonomy.effects")).map((row) => row.id));
  assert.deepEqual(story.filter((event) => !known.has(event.causation_id)), [], "todo fato aponta uma causa que existe");
  const decision = story.find((event) => event.type === "estudio.aprovacao.decidida")!;
  const [approval] = await world.rows("select content_hash, decided_by from autonomy.approvals");
  assert.deepEqual([(decision.data as Json).decided_by, (decision.data as Json).content_hash, decision.causation_id], [PERSON, approval.content_hash, id]);
  for (const sql of ["update autonomy.events set data = '{}'", "delete from autonomy.events"]) await assert.rejects(world.org((q) => q(sql)), { code: "42501" }, sql);
});

test("C29 feedback", async () => {
  await world.order();
  await world.drain();
  await world.decide((await world.pendingApproval())!, "denied", { note: "Mais curto, por favor" });
  await world.drain();
  const second = JSON.parse((await world.pendingApproval())!.content).content;
  assert.deepEqual([second.version, second.seconds], [2, 30]);
  assert.deepEqual(kindsOf().slice(-2), ["edit", "edit"], "só a montagem foi refeita");
  await world.decide((await world.pendingApproval())!, "approved");
  await world.drain();

  await world.order();
  await world.drain();
  const next = JSON.parse((await world.pendingApproval())!.content).content;
  assert.deepEqual([next.version, next.seconds], [1, 30], "o pedido seguinte já nasce corrigido");
});

test("C30 independência", async () => {
  await world.deliver();
  assert.equal(await world.count("estudio.deliveries"), 1, "sem par nenhum, o vídeo sai");
  assert.equal(await world.count("autonomy.executions where kind = 'publicar'"), 0);

  // Vinculado a um par que está fora do ar.
  const peer = await world.linkPeer();
  await peer.network.close();
  const order = await world.deliver();
  assert.equal((await world.org((q) => getExecution(q, order.id)))?.state, "completed");
  assert.equal(await world.count("estudio.deliveries"), 2);
  const publish = await world.execution("publicar");
  assert.equal(publish.state, "submitted", "a publicação espera sozinha");

  // E o Mural atende sem alcançar o estúdio.
  await world.muralDb.admin("update mural.links set events_url = 'http://127.0.0.1:9/nada' where id = $1", [peer.mural.link_id]);
  const alone = await peer.call("mural_publish", video(), { meta: { [CONTEXT]: contextOf() } });
  assert.equal(alone._meta[RECEIPT].outcome, "applied");
});

test("C31 recusa depois de resposta perdida", async () => {
  // O provedor gera, perde a resposta e sai do ar: nem a consulta responde, e a repetição toma 503.
  world.provider.faults.push("lose_response");
  world.provider.onEffect = () => {
    if (world.provider.jobs.size === 1) world.provider.down = true;
  };
  await world.order();
  await world.drain();
  world.advance(15);
  await world.drain();
  const doubtful = await world.execution("narrativa");
  assert.deepEqual([doubtful.state, doubtful.outcome, doubtful.attempts, doubtful.open_effects], ["submitted", "unknown", 2, ["narracao"]]);
  assert.equal(await world.count("autonomy.budget_reservations where key like '%/narracao' and state = 'reserved'"), 1, "o que talvez foi cobrado continua reservado");
  world.provider.down = false;
  world.advance(60);
  await world.drain();
  assert.ok(await world.pendingApproval());
  const narrations = world.provider.requests.filter((request) => request.kind === "narration");
  assert.equal(new Set(narrations.map((request) => request.key)).size, 1, "a chave não muda enquanto há dúvida");
  assert.equal([...world.provider.jobs.values()].filter((job) => job.kind === "narration").length, 1);
});
