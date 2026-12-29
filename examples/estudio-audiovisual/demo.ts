// `npm run demo` conta a história inteira; `npm run demo -- --sem-par` faz o mesmo sem o segundo produto.
// Este arquivo faz o papel das pessoas, do provedor de mídia e da rede. Os produtos são outros processos.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getBudget, getExecution, listPendingApprovals, listPendingItems, readEvents, type Execution } from "../../src/index.ts";
import { decide, submitOrder, UNIT, scopeOf } from "./estudio/estudio.ts";
import { revokeLink } from "./mural/mural.ts";
import { startSimulatedProvider } from "./provider.ts";
import { depsOf, estudioDb, estudioDeps, link, lossyNetwork, muralDb, one, processEnv, start, until, type Running } from "./world.ts";

const alone = process.argv.includes("--sem-par");
const began = Date.now();
const say = (text: string): void => console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(5)}s  ${text}`);
const chapter = (text: string): void => console.log(`\n${text}`);

console.log(`Estúdio audiovisual: demonstrador da DeskLabs Autonomy e do DeskLabs Protocol.
Os agentes são funções fixas: nenhum modelo de linguagem é chamado. O provedor de mídia é simulado${alone ? "" : ", o\nsegundo produto também"}, e
este roteiro faz o papel das pessoas. São de verdade o Postgres, os processos separados, o HTTP e a morte
do processo por SIGKILL.`);

const closing: (() => unknown)[] = [];
try {
  chapter("1. Instalação");
  const db = await estudioDb();
  closing.push(db.close);
  const provider = await startSimulatedProvider();
  closing.push(provider.close);
  const deps = estudioDeps(db, provider.url);
  const organization = randomUUID();
  const org = db.forOrganization(organization);
  await org((q) => q("insert into estudio.approvers (person) values ('pessoa:1')"));
  const env = { ...processEnv(db, deps), PROVIDER_URL: provider.url, LEASE_SECONDS: "2" };
  let estudio: Running = await start("estudio", env);
  closing.push(() => estudio.kill());
  say(`Estúdio no ar, processo ${estudio.child.pid}, com o banco dele.`);

  let revoke = async (): Promise<void> => undefined;
  let muralAdmin: typeof db.admin | undefined;
  if (alone) say("Não há segundo produto nesta execução.");
  else {
    const muralBase = await muralDb();
    closing.push(muralBase.close);
    muralAdmin = muralBase.admin;
    const muralDeps = depsOf(muralBase);
    const mural = await start("mural", processEnv(muralBase, muralDeps));
    closing.push(() => mural.kill());
    const network = await lossyNetwork(mural.url);
    closing.push(network.close);
    network.lose.push("mural_publish");
    const muralOrganization = randomUUID();
    const made = await link(deps, muralDeps, { estudio: organization, mural: muralOrganization }, { estudio: estudio.url, mural: network.url });
    say(`Mural no ar, processo ${mural.child.pid}, com outro banco.`);
    say("Uma pessoa de cada lado fez o vínculo: o Mural concede ao estúdio publicar, e nada mais.");
    revoke = () => revokeLink(muralDeps, muralOrganization, made.mural.link_id);
  }

  chapter("2. O pedido, o plano e a delegação");
  // A segunda mídia gerada perde a resposta; na quarta, o processo morre depois do efeito.
  provider.faults.push(null, "lose_response");
  let killed: number | undefined;
  provider.onEffect = async () => {
    if (provider.jobs.size !== 4 || killed) return;
    killed = estudio.child.pid;
    await estudio.kill();
  };
  const order = await submitOrder(deps, organization, { order_id: "pedido-1", theme: "cafeteria de bairro", budget: 300 });
  say(`Uma pessoa pediu: "${order.goal}". Orçamento: 300 centavos.`);
  const read = (id: string) => org((q) => getExecution(q, id)).then((execution) => execution!);
  const childrenOf = (id: string): Promise<Execution[]> => org((q) => q("select * from autonomy.executions where parent_id = $1 order by created_at", [id])).then(({ rows }) => rows);
  const port = new URL(estudio.url).port;
  await until("a morte do processo", async () => killed);
  say("A direção fez o plano e delegou à narrativa e aos recursos visuais, que trabalharam ao mesmo tempo.");
  say(`O provedor gerou a mídia e o processo ${killed} morreu por SIGKILL antes de ler a resposta.`);

  chapter("3. A queda e a retomada");
  estudio = await start("estudio", { ...env, PORT: port });
  say(`Outro processo assumiu: ${estudio.child.pid}. Ele espera a reserva vencer e a pausa entre tentativas, cerca de 12 s.`);
  const pending = () => org((q) => listPendingApprovals(q)).then((all) => all[0]);
  const first = await until("a primeira aprovação", pending);
  const parts = await childrenOf(order.id);
  const lost = await org((q) => q("select resolved_by from autonomy.effects where resolved_by = 'query'"));
  say(`Trabalho retomado. Tentativas: ${parts.map((part) => `${part.agent} ${part.attempts}`).join(", ")}.`);
  say(`Mídias geradas: ${provider.jobs.size}; pedidos ao provedor: ${provider.requests.length}. ${lost.rows.length} respostas perdidas foram resolvidas por consulta, sem gerar nada de novo.`);
  assert.equal(provider.jobs.size, 5);
  assert.equal(provider.requests.length, 5);

  chapter("4. A revisão e a aprovação humana");
  const shown = JSON.parse(first.content).content;
  say(`A pessoa vê a versão ${shown.version}, com ${shown.seconds} s, e nega: "Mais curto, por favor."`);
  await org((q) => decide(q, { approval: first, decision: "denied", person: "pessoa:1", note: "Mais curto, por favor." }));
  const second = await until("a segunda aprovação", pending);
  const again = JSON.parse(second.content).content;
  say(`A edição refez só a montagem. Versão ${again.version}, com ${again.seconds} s. A pessoa aprova exatamente este conteúdo: ${second.content_hash.slice(0, 19)}.`);
  await org((q) => decide(q, { approval: second, decision: "approved", person: "pessoa:1" }));
  const finished = await until("a entrega", async () => read(order.id).then((execution) => execution.state === "completed" && execution));
  say(`Vídeo entregue. Execução ${finished.state}, efeito ${finished.outcome}.`);

  if (muralAdmin) {
    chapter("5. A conversa com o segundo produto");
    const confirmed = await until("o retorno do Mural", () => org((q) => one(q, "select r.correlation_id, d.post_id, e.receipt, e.resolved_by, e.attempts from estudio.returns r, estudio.deliveries d, autonomy.effects e where d.execution_id = $1 and e.receipt->'resource'->>'id' = d.post_id", [order.id])));
    const posts = (await muralAdmin("select * from mural.posts")).rows;
    say("O Mural publicou, e a rede perdeu a resposta. O estúdio não repetiu nem disse que falhou: consultou o recibo.");
    say(`Recibo ${confirmed.receipt.receipt_id.slice(0, 8)}: ${confirmed.receipt.outcome}, resolvido por ${confirmed.resolved_by}. Publicações no Mural: ${posts.length}.`);
    say("O Mural avisou por evento assinado, e o estúdio ligou o aviso ao pedido pela correlação.");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].correlation_id, order.correlation_id);
    assert.equal(confirmed.correlation_id, order.correlation_id);

    await revoke();
    await until("o aviso de revogação", () => org((q) => one(q, "select 1 from estudio.links where revoked_at is not null")));
    say("Uma pessoa do Mural revogou o vínculo. A credencial deixou de valer na hora.");
  }

  chapter(`${alone ? "5" : "6"}. Outro pedido, ${alone ? "ainda sozinho" : "agora sem vínculo"}`);
  const next = await submitOrder(deps, organization, { order_id: "pedido-2", theme: "oficina de bicicletas", budget: 300 });
  const learned = await until("a aprovação do segundo pedido", pending);
  say(`O plano já nasceu com ${JSON.parse(learned.content).content.seconds} s: o estúdio guardou a correção da pessoa.`);
  assert.equal(JSON.parse(learned.content).content.seconds, 30);
  await org((q) => decide(q, { approval: learned, decision: "approved", person: "pessoa:1" }));
  await until("a segunda entrega", async () => (await read(next.id)).state === "completed");
  say("Vídeo entregue sem depender de ninguém.");

  chapter("Linha do tempo do primeiro pedido");
  const correlation = order.correlation_id;
  const events = await org((q) => readEvents(q, { correlation_id: correlation }));
  const start0 = events[0]!.occurred_at.getTime();
  for (const event of events) {
    const { agent, to, kind, cost, version, decision, decided_by, resolved_by, outcome, budget } = event.data as Record<string, unknown>;
    const detail = Object.entries({ para: to, tipo: kind, centavos: cost ?? budget, versão: version, decisão: decision, por: decided_by, resolvido_por: resolved_by, efeito: outcome }).filter(([, value]) => value !== undefined).map(([name, value]) => `${name}=${value}`).join(" ");
    console.log(`  +${((event.occurred_at.getTime() - start0) / 1000).toFixed(1).padStart(5)}s  ${(event.source === "local" ? "estúdio" : "mural").padEnd(8)}${event.type.padEnd(34)}${String(agent ?? "").padEnd(18)}${detail}`);
  }
  const budget = await org((q) => getBudget(q, { scope: scopeOf(order.id), unit: UNIT }));
  const left = await org((q) => listPendingItems(q));
  console.log(`\nCorrelação ${correlation}. Gasto: ${budget!.spent} de ${budget!.limit} centavos, ${budget!.reserved} reservados. Pendências abertas: ${left.length}.`);
  assert.deepEqual([budget!.spent, budget!.reserved, left.length], [190, 0, 0]);
  console.log("As conferências do roteiro passaram.");
} finally {
  for (const close of closing.reverse()) await close();
}
