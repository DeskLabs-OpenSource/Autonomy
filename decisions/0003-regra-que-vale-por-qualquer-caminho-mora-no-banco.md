# 0003: regra que vale por qualquer caminho mora no banco

- **Estado:** aceita
- **Data:** 2026-12-29
- **Quem decidiu:** construtor da fundação

## Contexto

Uma execução pode falhar por erro do handler, por reserva vencida e por prazo. Nos produtos, cada caminho
escrevia o próprio aviso, e algum ficava sem.

## Decisão

- Pendência de quem falhou, imutabilidade do estado final, cancelamento que impede a volta para a fila,
  cancelamento dos filhos e despertar do pai: gatilhos em `autonomy.executions`.
- Execução com efeito em aberto não termina como concluída nem recusada, e se falha ou é cancelada o desfecho é
  `unknown`: restrição e gatilho sobre `open_effects`.
- Decisão de aprovação, uso gasto e efeito aplicado não voltam atrás: gatilhos em `approvals` e `effects`. Não são
  fronteira contra quem tem o papel da aplicação, que ainda pode pedir e aprovar com nomes inventados; impedem
  que uma tela ou correção do produto desfaça o fato sem querer.
- "Execução viva tem próximo passo" e "quem trabalha tem reserva": restrições da tabela.
- Evento só de acréscimo e conteúdo de aprovação imutável: permissão, por tabela e por coluna.
- Transições na mesma árvore de execuções passam por uma trava por árvore. Sem ela, dois filhos que terminam
  juntos não se veem, e o pai não acorda; e cancelar o pai enquanto um filho termina pode travar os dois.
- A ordem é sempre árvore, depois linha. `ctx.tx` também a segue, porque a função pode delegar.
- A varredura não espera trava nenhuma: o que está trancado fica para a volta seguinte. Ela roda antes de toda
  reserva, e esperar deixaria uma transação pendurada parar a fila de todas as organizações.

## Alternativas descartadas

| Alternativa | Por que não |
|---|---|
| Repetir a regra em cada função | É assim que um caminho novo nasce sem o aviso |
| Trava por linha do pai | Cancelar tranca de cima para baixo e terminar, de baixo para cima: trava cruzada |
| Gatilho para impedir `update` em eventos | Permissão ausente é mais simples e não depende de código |

## Consequências

**Boas:**

- Um `update` feito à mão pelo produto também respeita as regras.

**Custos:**

- Parte do comportamento está em PL/pgSQL, longe do TypeScript. Quem depura precisa olhar os dois.
- A trava por árvore põe em fila os filhos do mesmo pai na hora de terminar e em `ctx.tx`. Cancelar e responder a uma
  espera também aguardam o `ctx.tx` em curso, que por isso precisa ser curto.
- Transação pendurada segura a própria execução até a conexão cair. `idle_in_transaction_session_timeout` põe teto nisso.

## Quando rever

Se a espera pela trava aparecer numa medida com árvores largas.
