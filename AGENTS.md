# AGENTS.md

Para qualquer assistente de código que altere este repositório ou adote um módulo num produto.

## Se você vai adotar

Leia "Adotar" e "O que custa" no [`README.md`](README.md), e a seção do módulo em
[`docs/extracoes.md`](docs/extracoes.md). Adote um módulo, num caminho, com o teste do produto
mostrando o defeito antes. Não envolva a API em outra camada.

Os erros que mais custam:

- Chamar `send` dentro da transação de `beginEffect`: a chave precisa estar confirmada antes. `runEffect` já faz.
- Usar um hash dos argumentos como `operation`. Sem identidade própria, use `operationFor`.
- Dizer `not_applied` num timeout, ou devolver a reserva de orçamento em `unknown`.
- Declarar `key_ttl_seconds` ou `absence_is_proof` sem o receptor garantir.
- Efeito externo dentro de `ctx.step`, mesmo com `runEffect`: o passo guarda "não sei" como se fosse resultado.
  O caminho é `ctx.effect`.
- Ler `answered: true` de `ctx.waitFor` como aprovação. Quer dizer que alguém respondeu: olhe `value`.
- Dizer `key_spent` ou `expiry_honored` sem o receptor garantir. São o que deixa uma recusa encerrar a dúvida.
- Ignorar `unresolved` de `operationFor`: há um pedido pendente que este pode estar repetindo com outras palavras.
- Submeter de novo, com chave nova, o que falhou depois de um efeito. Use `retryExecution`.
- Mostrar `state` a outro produto sem `externalState`.
- Capturar tudo em volta de `ctx.waitFor`: a parada é uma exceção que precisa subir.
- Nome de passo com hora ou número aleatório: na retomada ele não é achado.

## Se você vai alterar

- Rode `pnpm verify` com `TEST_DATABASE_URL` (veja [`CONTRIBUTING.md`](CONTRIBUTING.md)).
- Regra nova traz teste e uma linha em [`scripts/sabotage.ts`](scripts/sabotage.ts) que a quebra. Se a
  sabotagem sobrevive, o teste não prova a regra.
- Módulo só importa `shared.ts`, e o SQL dele só cita as próprias tabelas. Um teste cobra os dois. As exceções
  são `worker.ts`, que junta `executions` e `effects`, e `sql/executions-events.sql`, opcional.
- Em `executions`, tranque a árvore (`lockTree`) antes de qualquer linha dela.
- O preâmbulo dos cinco arquivos SQL é idêntico. Mudou um, mude todos.
- Regra que precisa valer por qualquer caminho vai para o banco (restrição, permissão ou gatilho).
- Campo de dado é `snake_case`, igual à coluna e ao Protocol; função é `camelCase`.
- Todo instante aceita `now`; sem ele, vale o relógio do banco. Não use `new Date()` nos módulos.
- Peça nova passa pelos critérios de [`docs/adiados.md`](docs/adiados.md): dois produtos que precisem dela.
- Decisão que alguém vai questionar depois vira registro em [`decisions/`](decisions).
