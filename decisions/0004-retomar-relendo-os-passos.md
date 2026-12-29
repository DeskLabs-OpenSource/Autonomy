# 0004: retomar relendo os passos gravados

- **Estado:** aceita
- **Data:** 2026-12-29
- **Quem decidiu:** construtor da fundação

## Contexto

Em regra, os dois produtos repetem o trabalho inteiro quando ele é interrompido. Um trabalho de várias
etapas caras, com espera por uma pessoa no meio, não cabe nisso.

## Decisão

O handler é uma função comum. A cada retomada ela roda do começo, e o passo já dado devolve o que gravou.
Esperar alguém ou os filhos encerra a tentativa e solta o trabalhador; a execução volta com a resposta ou
quando o prazo da espera vence. O valor de um passo passa por JSON também na primeira vez, para a retomada
não ver nada diferente.

O nome identifica o passo. Repetido na mesma execução, é erro.

Efeito externo é um passo próprio, `ctx.effect`: veja a [0006](0006-efeito-como-passo-e-refazer.md).

## Alternativas descartadas

| Alternativa | Por que não |
|---|---|
| Máquina de estados declarada pelo produto | Mais código e mais nomes para o mesmo resultado nos fluxos lidos |
| Guardar um ponto de retorno livre | Cada handler teria de decidir o que gravar e o que pular |
| Manter o trabalhador ocupado na espera | A espera morre com o processo, que é o que se quer evitar |

## Consequências

**Boas:**

- Ler o handler é ler o fluxo.

**Custos:**

- Código fora de passo roda a cada retomada. Data, sorteio e leitura externa precisam estar num passo.
- Trocar o nome ou a ordem dos passos com execuções vivas muda o que elas fazem. Mudança grande pede `kind` novo.
- A parada é uma exceção: capturar tudo em volta dela a esconde. A execução já mudou de estado e nada se perde,
  mas o resto do handler roda à toa.

## Quando rever

Se um produto precisar mudar handlers com frequência enquanto há execuções de dias em andamento.
