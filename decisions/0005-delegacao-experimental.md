# 0005: delegação entra como experimental, dentro de `executions`

- **Estado:** aceita
- **Data:** 2026-12-29
- **Quem decidiu:** construtor da fundação

## Contexto

Nenhum dos dois produtos entrega trabalho a outro agente e recebe o resultado. O demonstrador da família
precisa disso. Pela regra da casa, peça comum exige dois usos reais, e esta não tem.

## Decisão

Fica em `executions`, marcada EXPERIMENTAL no código, nos testes e nos documentos. Um filho:

- nasce só pela mão de quem tem a posse do pai, na transação do passo;
- não passa da profundidade máxima (padrão 3) nem do prazo do pai;
- não pode ser de um agente que já está na linha de quem delega;
- recebe uma fatia do orçamento, quando o pai tem um, e a soma das fatias não passa dele;
- é cancelado se o pai terminar antes.

## Alternativas descartadas

| Alternativa | Por que não |
|---|---|
| Módulo próprio | Depende da reserva, dos passos e do estado do pai: não funcionaria sozinho |
| Deixar de fora | O demonstrador escreveria a própria versão, e a hipótese não seria testada |
| Permitir o mesmo agente até N vezes | Não há medida que diga N. Recusar é simples, e o erro aparece logo |
| Devolver ao pai a sobra da fatia | Quem sabe o gasto real é o módulo `budget`; aqui só se conta o que foi repartido |

## Consequências

**Boas:**

- Um laço de delegação é recusado antes de gastar.

**Custos:**

- Os passos de banco (`ctx.tx`) de execuções da mesma árvore entram em fila, para delegar e cancelar não se
  travarem.
- Quem delegou ou foi delegado não pode ser refeito com `retryExecution`: os filhos são da execução antiga.
- Acerto de orçamento feito numa fatia depois de `closeSlice` não chega à origem.
- Um agente não pode delegar a si mesmo uma parte menor. Quem precisar dá outro nome ao papel.

## Quando rever

Quando um produto delegar de verdade: confirma ou remove. Se nenhum delegar até a 0.3, sai.
