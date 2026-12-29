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
- "Execução viva tem próximo passo" e "quem trabalha tem reserva": restrições da tabela.
- Evento só de acréscimo e conteúdo de aprovação imutável: permissão, por tabela e por coluna.
- Transições na mesma árvore de execuções passam por uma trava por árvore. Sem ela, dois filhos que terminam
  juntos não se veem, e o pai não acorda; e cancelar o pai enquanto um filho termina pode travar os dois.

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
- A trava por árvore põe em fila os filhos do mesmo pai na hora de terminar. Só nessa hora.

## Quando rever

Se a espera pela trava aparecer numa medida com árvores largas.
