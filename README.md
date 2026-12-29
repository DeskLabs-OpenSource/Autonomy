# DeskLabs Autonomy

Cinco módulos pequenos para um produto trabalhar sozinho sem mentir sobre o que fez: efeitos externos,
execuções duráveis, aprovações, orçamento e registro de eventos. Rodam no Postgres do próprio produto,
dentro das transações dele.

**Estado: 0.1.0, experimental.** A API pode mudar em 0.2. O pacote não está no npm: o caminho está em
[Como adotar hoje](#como-adotar-hoje).

| Medido, na CI e num servidor à parte | Não medido |
|---|---|
| Postgres 16 e 17 de verdade, com conexões simultâneas e processo morto com SIGKILL | Uso em produto: **nenhum adotou** |
| Trinta e um cenários num [demonstrador](examples/estudio-audiovisual), com um segundo produto em outro processo | Carga, árvores largas, meses de dados |
| Cada regra quebrada de propósito, e o teste dela caindo | Modelo de linguagem: os agentes do demonstrador são funções fixas |

## O que resolve

| Módulo | O problema |
|---|---|
| [`effects`](src/effects.ts) | A resposta se perdeu. O efeito saiu ou não? Repetir pode duplicar; dizer "falhou" pode ser mentira |
| [`executions`](src/executions.ts) + [`worker`](src/worker.ts) | O processo morreu no meio de um trabalho longo. Quem continua, de onde, e quem fica sabendo se não der |
| [`approvals`](src/approvals.ts) | A pessoa aprovou uma coisa, e outra parecida rodou; ou rodou duas vezes; ou rodou no mês seguinte |
| [`budget`](src/budget.ts) | Dez pedidos simultâneos conferem o saldo, todos veem que cabe, e todos gastam |
| [`events`](src/events.ts) | O que aconteceu, por causa de quê, sem que alguém possa reescrever depois |

Os estados são os da família: `submitted | working | input_required | completed | failed | canceled |
rejected` para o trabalho, e `applied | not_applied | unknown` para o efeito no mundo.

## O que não é

- Não é servidor, orquestrador nem painel: são funções e tabelas. O laço, a tela e o alerta são do produto.
- Não garante "exatamente uma vez" num sistema de fora. Garante que a incerteza fica registrada e só sai
  por consulta, por repetição com a mesma chave num receptor que a respeita, ou por uma pessoa. Uma recusa
  na repetição não apaga a dúvida da primeira chamada.
- Não decide quem pode aprovar, gastar ou cancelar. Isso é conferido pelo produto antes de chamar.
- Não substitui o DeskLabs Protocol, que trata da conversa entre produtos. Um não exige o outro.

## Usar

O produto entrega uma função `q(sql, params)` já dentro da transação, com a organização na sessão. A do
driver `pg` serve:

```ts
const forOrganization = (organizationId) => async (fn) => {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.organization_id', $1, true)", [organizationId]);
    const result = await fn((sql, params) => client.query(sql, params));
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
};
```

Um efeito externo:

```ts
const { outcome } = await runEffect(forOrganization(id), {
  operation: `pedido-${pedido}/avisar`,       // a identidade da operação, e não um hash do conteúdo
  body: { to, text },
  key_ttl_seconds: 86_400,                     // só se o receptor declara respeitar a chave
  check: ({ idempotency_key }) => consultarRecibo(idempotency_key),
  send: ({ idempotency_key, body }) => enviar(idempotency_key, body),
});
// "unknown" não é falha: não repita, não negue, mostre como pendência.
```

`send` devolve `{ outcome: "applied", receipt }` ou `{ outcome: "not_applied" | "unknown", reason }`, sempre
sobre **esta** chamada; exceção conta como `unknown`. Se uma tentativa anterior ficou sem resposta,
`not_applied` é gravado como `unknown`, com a mesma chave. Duas coisas encerram a dúvida pela negativa: o
receptor guardou a recusa sob a chave (`key_spent: true`), ou ele recusa pedido vencido (`expiry_honored`, com
`expires_at` enviado) e, passado o prazo, `check` diz que não achou e que isso é prova.

Quando uma pessoa resolve com `resolveEffect`, `on_applied` só roda na próxima `runEffect` daquela operação.
Se não vai haver outra, grave o fato do produto na transação de `resolveEffect`.

Um trabalho longo, que retoma do passo em que parou:

```ts
const handlers = {
  video: async (ctx) => {
    const roteiro = await ctx.step("roteiro", ({ signal }) => escrever(ctx.execution.input, signal));
    const resposta = await ctx.waitFor("roteiro-aprovado", { deadline_seconds: 86_400 });
    if (!resposta.answered) return ctx.cancel("ninguém respondeu", { needs_person: true });
    if (resposta.value.decision !== "approved") return ctx.cancel("a pessoa negou"); // responder não é aprovar
    const video = await ctx.effect("montagem", {
      body: roteiro,
      key_ttl_seconds: 86_400,
      check: ({ idempotency_key }) => consultarMontagem(idempotency_key),
      send: ({ idempotency_key, body }) => montar(idempotency_key, body),
    });
    if (video.outcome === "not_applied") throw new AutonomyError("montagem_recusada", video.reason);
    return video.receipt;
  },
};
await workOnce({ system, forOrganization, handlers }); // chame em laço; nextWakeAt diz quando
```

O formato de `value` é do produto: é o que ele passou a `provideInput`. O fluxo inteiro, com os cinco módulos
juntos e uma resposta perdida no meio, está em [`test/together.test.ts`](test/together.test.ts) e roda na CI.

**Efeito externo é sempre `ctx.effect`, e nunca `runEffect` dentro de `ctx.step`.** `step` guarda qualquer
valor, até "não sei". `ctx.effect` só guarda desfecho conhecido, repete com a mesma identidade, espera sem
gastar tentativa quando a chamada de um processo morto ainda pode estar no ar, e impede a execução de
terminar como concluída enquanto houver dúvida.

| Como terminar | Estado | Pendência |
|---|---|---|
| devolver um valor | `completed` | não |
| `ctx.finishWithoutEffect`: não havia o que fazer | `completed`, `not_applied` | não |
| `ctx.reject`: recusado antes de qualquer efeito | `rejected` | não |
| `ctx.cancel(motivo)`: uma pessoa negou | `canceled` | não |
| `ctx.cancel(motivo, { needs_person: true })`: uma regra encerrou (prazo, teto) | `canceled` | sim |
| lançar `AutonomyError` com `retry: "never"`, ou esgotar as tentativas | `failed` | sim |

**Refazer o que parou com pendência.** `retryExecution(q, { id, by })` aceita a que falhou e a que
`ctx.cancel` encerrou com `needs_person`, e cria uma execução que continua a antiga: aproveita os passos dados
e mantém a identidade dos efeitos, então o que já saiu não sai de novo. São refeitos só o efeito recusado
(`not_applied`) e a espera que venceu sem resposta. Todo o resto vale como foi gravado, até uma resposta
negativa. Se um passo cria um pedido com prazo (uma aprovação), ponha `ctx.execution.id` no nome dele, para a
refeita pedir outro em vez de esperar pelo vencido. Submeter outra execução com
chave nova **repete** os efeitos. Se isso puder acontecer no seu produto, dê a `ctx.effect` uma `operation` do
negócio (`pedido-123/cobrar`).

**Mostrar o estado a outro produto.** `input_required` aqui é qualquer espera; no Protocol, é só quando quem
pediu precisa responder. Passe por `externalState(execution, nomesQueSãoDeQuemPediu)` antes de responder.

**Fim na auditoria.** `sql/executions-events.sql`, opcional, grava um evento `execution.<estado>` com agente,
versão e desfecho na transação de qualquer fim, inclusive prazo vencido e cancelamento.

## Como adotar hoje

O pacote não está no npm, e `dist/` não vai no repositório. O caminho é um arquivo fechado dentro do produto. Só
precisa de Node 22 e pnpm 9, sem conta nem credencial:

```sh
git clone --branch v0.1.0 https://github.com/DeskLabs-OpenSource/Autonomy.git && cd Autonomy
pnpm install && pnpm pack          # compila e gera desklabs-autonomy-0.1.0.tgz
# no produto: guarde o arquivo em vendor/ e versione
pnpm add ./vendor/desklabs-autonomy-0.1.0.tgz   # o lockfile guarda a soma e recusa arquivo trocado
```

Anote ao lado o commit de origem (`git rev-parse HEAD`). Atualizar é gerar outro arquivo e comparar `sql/`.

- **Licença.** MIT: o arquivo leva o `LICENSE`, que precisa seguir junto.
- **Postgres 16 no mínimo.**
- **Quem roda a migration** precisa poder criar papel, por causa de `autonomy_app`.
- **Ordem.** Os arquivos de módulo não dependem um do outro. Só `executions-events.sql` vem depois de
  `executions.sql` e `events.sql`. `ctx.effect` precisa de `effects.sql` e `executions.sql`.

## Adotar, um módulo de cada vez

1. Copie `sql/<módulo>.sql` como migration do seu produto. Nenhum depende do outro.
2. Dê o acesso ao papel da aplicação: `grant autonomy_app to <papel> with inherit true;`. O papel não
   pode ter `BYPASSRLS`. O arquivo cria `autonomy_app`, sem login; ele vale para o servidor Postgres inteiro.
3. Importe só o módulo: `@desklabs/autonomy/effects`.
4. `executions` pede um segundo papel, com `BYPASSRLS`, usado só para reservar e recolher trabalho de
   todas as organizações. Numa instalação de uma organização só, o papel da aplicação basta.

5. Ponha `idle_in_transaction_session_timeout` nos papéis (alguns minutos): conexão morta com transação aberta
   segura travas até cair.

Comece por `effects` no caminho que mais dói: uma chamada externa que hoje trata timeout como falha.

## O que custa

- **Postgres 16 ou mais novo**, por causa do `with inherit true`.
- **Transação de verdade.** Cliente que fala com o banco por HTTP, sem transação, não serve.
- **A organização na sessão**, em `app.organization_id`. Quem isola de outro jeito precisa ligar os dois.
- **O trabalho vira passos com nome.** O handler roda do começo a cada retomada, então tudo o que não é
  repetível precisa estar dentro de um passo. É a mudança que mais pesa em código existente.
- **`ctx.tx` precisa ser curto.** Ele tranca a árvore da execução: cancelar, responder a uma espera e os
  passos de banco dos irmãos esperam por ele. Chamada de rede não entra ali.
- **Mais escrita.** Cada passo são duas transações curtas; cada efeito, duas. Não foi medido sob carga.
- **Guarda e apagamento são do produto.** A aplicação não recebe `delete`. Guarde ponteiro, e não dado
  pessoal, em `events`; o corpo em `effects` some quando o efeito se resolve, e o recibo fica.
- **A API pode mudar** enquanto for 0.y. Fixe a versão.

## Ver funcionando

Com o Postgres descartável de [`CONTRIBUTING.md`](CONTRIBUTING.md), `pnpm demo` conta, no terminal, a história de um [estúdio audiovisual](examples/estudio-audiovisual) que usa os
cinco módulos, morre no meio e conversa com um segundo produto. `pnpm evaluate` roda os
[trinta e um cenários](evaluations) sobre ele. Os agentes do exemplo são funções fixas, sem modelo de linguagem.

## Mais

[`docs/extracoes.md`](docs/extracoes.md): de onde veio cada módulo e o que é dele. [`docs/adiados.md`](docs/adiados.md):
o que ficou de fora e o que faria entrar. [`decisions/`](decisions): por que é assim.
[`CONTRIBUTING.md`](CONTRIBUTING.md): rodar e mudar. [`CHANGELOG.md`](CHANGELOG.md): o que muda em cada versão.
[`SECURITY.md`](SECURITY.md): relatar falha. Licença [MIT](LICENSE).
