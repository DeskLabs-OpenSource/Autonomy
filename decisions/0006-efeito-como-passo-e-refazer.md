# 0006: o efeito é um passo próprio, e refazer continua a execução antiga

- **Estado:** aceita
- **Data:** 2026-12-29
- **Quem decidiu:** construtor da fundação

## Contexto

A primeira versão mandava chamar `runEffect` dentro de `ctx.step`. O passo guardava qualquer valor, e a
execução com resposta perdida terminava `completed` e `applied`. Os padrões também não combinavam: um voo de
120 s contra três tentativas em 90 s, então quem morria no meio da chamada falhava antes de poder conferir. E
não havia como refazer uma execução que falhou sem repetir os efeitos dela.

## Decisão

- `ctx.effect` é o único caminho para efeito externo num handler. Só guarda desfecho conhecido. Dúvida e recusa
  passageira lançam erro repetível; chamada ainda no ar adia até o fim do voo, sem gastar tentativa. `ctx.step`
  deixou de oferecer `operation`, para não haver dois jeitos.
- O efeito começado fica em `open_effects` na execução, e o banco recusa concluir com um em aberto. Assim vale
  também para o handler que captura o erro, e para o que toma outro caminho na retomada.
- `authorize` roda na transação que grava a chave, para gastar a aprovação ali. Gastá-la num `ctx.tx` anterior
  também serve: o passo é durável, e a retomada não o repete.
- Refazer (`retryExecution`) cria outra execução, com os passos copiados e a mesma `operation_id`. O estado
  final da antiga não muda. Vale para `failed` e para `canceled` com `needs_person`. Efeito recusado e espera
  vencida não são copiados: copiar a recusa faria a refeita falhar sem enviar nada. Por isso o passo de efeito
  é gravado como `effect:<nome>`, assim como a espera é `input:<nome>`.
- Pedido inválido (corpo que não é JSON, prazo de voo zero) ou sem autorização não deixa dúvida: sem linha gravada do
  efeito, nada saiu. A dúvida de uma tentativa anterior continua.
- O fim por regra é `canceled`, com pendência quando ninguém decidiu. `failed` fica para defeito.

## Alternativas descartadas

| Alternativa | Por que não |
|---|---|
| Só documentar que o handler deve lançar em `unknown` | O próprio teste de referência errou isso |
| Conferir `autonomy.effects` ao concluir | `executions` passaria a depender da tabela de outro módulo |
| Aumentar as tentativas ou encurtar o voo | Só muda os números em que o caso falha |
| Reabrir a execução falhada | Quebraria a regra de que estado final não muda, em que a pendência e os eventos se apoiam |
| Gancho no trabalhador para o evento de fim | Prazo, reserva vencida e cancelamento terminam fora dele; o gatilho opcional pega todos |

## Consequências

**Boas:**

- O handler escrito do jeito óbvio não mente.

**Custos:**

- `worker.ts` importa `effects.ts`. Quem não usa `ctx.effect` não precisa do SQL de `effects`.
- Um efeito que nunca se resolve segura a execução até o prazo ou o limite de tentativas, e ela falha com pendência.

## Quando rever

Se um produto precisar de efeito em segundo plano, que a execução não espera.
