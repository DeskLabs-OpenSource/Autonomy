# De onde veio cada módulo

Fonte: leitura do código do DeskVoice (`01f9ae0`) e do DeskcommCRM (`f0af6cac5`), em 29/12/2026. Os
caminhos são relativos a cada produto. "Aparece" quer dizer que o código está lá; não quer dizer que o
defeito foi visto em produção, a não ser quando o texto diz. Nada foi copiado: o que se extraiu foi o
comportamento. **Nenhum produto adotou estes módulos ainda**; o custo de adoção é estimativa por leitura.

## effects

| | |
|---|---|
| **Problema** | A chamada saiu e a resposta não voltou. Tratar como falha leva a duplicar ou a negar o que aconteceu |
| **Onde aparece** | DeskcommCRM: `lib/agent-engine/edge/crm/send-ledger.ts` grava a intenção antes do envio e resolve a queda do processo, mas não tem estado entre `failed` e `accepted`; o timeout do canal vira falha e gira a chave. DeskVoice: `packages/tools/src/connectors/deskcomm-agenda.ts` distingue `uncertain` e, num ramo ainda fora da `main`, guarda chave e corpo só na memória do processo; `packages/tools/src/tools/send_whatsapp.ts` trata exceção como falha |
| **Parte universal** | Gravar chave e corpo antes; manter os dois na incerteza; conferir antes de repetir; não tirar conclusão de "não achei" |
| **Parte do domínio** | O que é a operação, como se chama e se confere o outro lado, quando uma recusa é certa, o que dizer à pessoa |
| **API mínima** | `runEffect`. Separados, para quem tem laço próprio: `beginEffect`, `settleEffect`. `operationFor` para pedido sem identidade, que também diz o que está pendente; `listUnknownEffects` e `resolveEffect` para a tela |
| **Teste isolado** | `test/effects.test.ts`, num banco só com `sql/effects.sql` e um receptor simulado que perde a resposta. O processo morto é um processo de verdade, com SIGKILL |
| **Custo de adoção** | Baixo. DeskVoice: trocar o mapa em memória da agenda por `operationFor` e `runEffect`, com a ligação passando a abrir transação própria. DeskcommCRM: médio, porque o `send_ledger` também guarda mídia e fronteira de envio, que ficam lá |
| **Como evolui** | O achado de `check` tem a forma da resposta de `desklabs_get_receipt`. Se o recibo do Protocol mudar, muda aqui |

## executions

| | |
|---|---|
| **Problema** | Trabalho em segundo plano que some, roda duas vezes ou morre calado quando o processo cai |
| **Onde aparece** | DeskcommCRM: `lib/agent-engine/queue/queue.ts` e `lease-vivo.ts` têm reserva, batida com teto, recolhimento contínuo e aviso na mesma instrução; em regra não retomam por passo. DeskVoice: `packages/core/src/queue.ts` e `apps/routines/src/runner.ts` não têm reserva com prazo, recolhem só na partida, e o próprio comentário aponta o conserto |
| **Parte universal** | Reserva com token; tentativa contada ao pegar; adiar diferente de falhar; passo gravado; parar à espera de alguém; pendência na transação da morte |
| **Parte do domínio** | Os passos, o que é urgente, quem recebe a pendência, a regra de "um por contato", o que fazer com organização suspensa |
| **API mínima** | `submitExecution` e `workOnce`. No handler: `step`, `effect`, `tx`, `waitFor`, `cancel`. Fora dele: `provideInput`, `cancelExecution`, `retryExecution`, `listPendingItems`, `externalState` |
| **Teste isolado** | `test/executions.test.ts`, num banco só com `sql/executions.sql`: quinze conexões disputando, relógio injetado, trabalhador morto com SIGKILL, posse roubada no meio do passo, transação pendurada. `ctx.effect` tem o seu, `test/effect-step.test.ts`, com os dois módulos que une |
| **Custo de adoção** | Médio no DeskVoice: uma rotina por vez pode passar para a tabela nova, com as duas filas convivendo. Alto no DeskcommCRM: a fila dele tem exclusão por contato e prioridade, que aqui estão adiadas; hoje não se recomenda trocar |
| **Como evolui** | Exclusão por chave é a próxima peça provável. O formato de `execution_steps` é o que mais precisa de cuidado: trocar o nome de um passo com execuções vivas faz o passo rodar de novo |

**Delegação (EXPERIMENTAL).** `spawnChild`, `waitForChildren` e as colunas de pai, profundidade, linha e
fatia. Nenhum dos dois produtos delega trabalho entre agentes: o DeskVoice passa a ligação
(`packages/tools/src/handoff.ts`, teto de três, com A, B, A permitido) e o DeskcommCRM troca o dono da
conversa (`lib/agent-engine/agent/transferir-agente.ts`, sem teto). Confirma a hipótese um produto que
delegue e receba o resultado de volta. Derruba, um fluxo legítimo em que o mesmo agente precise aparecer
duas vezes na linha, porque aqui isso é recusado.

## approvals

| | |
|---|---|
| **Problema** | A autorização não está presa ao que roda: outro conteúdo, segunda vez, fora do prazo |
| **Onde aparece** | Metade em cada um. DeskVoice: `packages/tools/src/approval.ts` tem pedido, prazo e padrão, mas prende só à ligação, e `packages/tools/src/mcp/tool.ts` mostra 1.000 caracteres e executa tudo. DeskcommCRM: `lib/agent-engine/agent/approved-reply.ts` envia exatamente o corpo aprovado, mas só vale para resposta de texto e não vence por tempo |
| **Parte universal** | Conteúdo inteiro com hash; prazo conferido ao decidir e ao gastar; uso único; sem resposta é não |
| **Parte do domínio** | O que precisa de aprovação, quem pode dar, como avisar, como a tela explica o conteúdo |
| **API mínima** | `requestApproval`, `decideApproval`, `consumeApproval`. De apoio: `listPendingApprovals`, `expireApprovals`, `cancelApproval` |
| **Teste isolado** | `test/approvals.test.ts`: dez consumos simultâneos, um caractere trocado, relógio um segundo depois, e tentativa de trocar o conteúdo, a decisão e o uso direto no banco |
| **Custo de adoção** | Baixo para ação nova. No DeskVoice, a tela precisa mostrar o conteúdo inteiro e mandar o `content_hash` de volta, e o padrão "aprovar sem resposta" deixa de existir. No DeskcommCRM, a invalidação por mudança de contexto continua lá: quem muda o contexto chama `cancelApproval` |
| **Como evolui** | Aprovar um conjunto (até tal valor, tal número de vezes) é pedido provável e muda o sentido de "uso único": seria outra função |

## budget

| | |
|---|---|
| **Problema** | Conferir o gasto já registrado antes de gastar deixa passar tudo o que está em curso |
| **Onde aparece** | DeskVoice: `takeSlot`, em `packages/tools/src/run-tool.ts`, reserva a vaga antes e a gasta na dúvida, na memória de um processo; o teto mensal é conferido só no começo da ligação. DeskcommCRM: `lib/agent-engine/edge/llm/orcamento.ts` decide sobre o gasto já registrado, sem reserva, e o limite por execução da versão do agente não é aplicado no turno real |
| **Parte universal** | Reservar sob trava, acertar com o real, devolver só com certeza, contar na dúvida |
| **Parte do domínio** | Quanto custa cada coisa, o período, o aviso antes do teto, o que nunca é bloqueado |
| **API mínima** | `setBudget`, `reserveBudget`, `settleBudget`, `releaseBudget`, `getBudget`. EXPERIMENTAL: `openSlice`, `closeSlice` |
| **Teste isolado** | `test/budget.test.ts`: vinte reservas simultâneas de 30 num limite de 100, e passam três |
| **Custo de adoção** | Baixo como teto novo por execução. Trocar o teto mensal exige semear o gasto do mês e estimar o custo antes da chamada, o que nem todo provedor facilita. As reservas do mesmo limite entram em fila: um limite por organização com muitas chamadas curtas precisa ser medido |
| **Como evolui** | Aviso ao cruzar um percentual é decisão pura sobre `getBudget`, e fica no produto até se repetir |

`executions` também reparte orçamento entre filhos, com as próprias colunas, para funcionar sozinho: ele
confere só a soma das fatias. Quem quer o gasto real controlado chama `openSlice` na mesma transação de
`spawnChild`.

## events

| | |
|---|---|
| **Problema** | Reconstruir o que aconteceu e por quê, com a certeza de que a aplicação não reescreveu, e parar um laço entre produtos |
| **Onde aparece** | DeskVoice: `packages/core/src/events.ts`, com escritor único; a auditoria da empresa já é só de acréscimo por permissão, e a linha do tempo da ligação não é. DeskcommCRM: `event_log`, que é também fila, com a causa por convenção em `metadata`. Nenhum dos dois tem correlação, causa e saltos como campos |
| **Parte universal** | Permissão só de inserir e ler; gravar na transação do fato; correlação, causa e saltos; deduplicar o que vem de fora por `source` + `id` |
| **Parte do domínio** | O vocabulário de tipos, o que é dado pessoal, o prazo de guarda, a entrega |
| **API mínima** | `recordEvent`, `causedBy`, `readEvents` |
| **Teste isolado** | `test/events.test.ts`: `update`, `delete` e `truncate` recusados pelo banco aos dois papéis, e oito gravações simultâneas do mesmo evento de fora |
| **Custo de adoção** | Baixo ao lado do registro que existe; alto para substituí-lo. No DeskVoice a transcrição é reescrita pelo prazo de guarda, então ela não pode morar aqui: só o ponteiro |
| **Como evolui** | O envelope de saída é do Protocol. Se um consumidor precisar reler em ordem, veja o cursor em [`adiados.md`](adiados.md) |
