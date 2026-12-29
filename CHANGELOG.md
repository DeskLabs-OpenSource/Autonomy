# Changelog

Em 0.y, a API e o SQL podem mudar de uma linha para outra (`0.1` para `0.2`). Mudança no SQL diz como migrar.

## 0.1.0 (experimental)

Primeira versão pública. Nenhum produto a usa ainda.

- `effects`: chave e corpo gravados antes da chamada, resultado `unknown` que só sai por consulta, por repetição com a
  mesma chave ou por uma pessoa.
- `executions` e `worker`: reserva com token, passos gravados, espera por uma pessoa, efeito como passo, pendência na
  transação da falha e refazer sem repetir o que já saiu. A delegação entre agentes é experimental.
- `approvals`: aprovação presa ao conteúdo exato, com prazo e uso único.
- `budget`: reserva antes do gasto, acerto com o real e fatias (experimentais).
- `events`: registro só de acréscimo, com correlação, causa e saltos.
- Demonstrador audiovisual com trinta e um cenários, e sabotagem de cada regra.

Exige Postgres 16 ou mais novo.
