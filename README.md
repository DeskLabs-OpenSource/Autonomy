# DeskLabs Autonomy

Cinco módulos pequenos para um produto trabalhar sozinho sem mentir sobre o que fez: efeitos externos,
execuções duráveis, aprovações, orçamento e registro de eventos. Rodam no Postgres do próprio produto,
dentro das transações dele.

**Estado: 0.1.0, experimental.** Testado contra Postgres 17 de verdade, com concorrência e processo
morto. Nenhum produto o adotou ainda, e o pacote não é publicado.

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
  por consulta, por repetição com a mesma chave num receptor que a respeita, ou por uma pessoa.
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

`send` devolve `{ outcome: "applied", receipt }` ou `{ outcome: "not_applied" | "unknown", reason }`.
Exceção conta como `unknown`.

Um trabalho longo, que retoma do passo em que parou:

```ts
const handlers = {
  video: async (ctx) => {
    const roteiro = await ctx.step("roteiro", ({ signal }) => escrever(ctx.execution.input, signal));
    const resposta = await ctx.waitFor("roteiro-aprovado", { deadline_seconds: 86_400 });
    if (!resposta.answered) return ctx.reject("ninguém respondeu");
    return ctx.step("montagem", ({ operation }) => montar(operation, roteiro));
  },
};
await workOnce({ system, forOrganization, handlers }); // chame em laço; nextWakeAt diz quando
```

`ctx.reject` só cabe se nada foi feito fora do produto até ali. O fluxo inteiro, com os cinco módulos
juntos, está em [`test/together.test.ts`](test/together.test.ts) e roda na CI. Quem termina sem ter feito o que
o objetivo pedia usa `ctx.finishWithoutEffect`, para o desfecho sair `not_applied`.

## Adotar, um módulo de cada vez

1. Copie `sql/<módulo>.sql` como migration do seu produto. Nenhum depende do outro.
2. Dê o acesso ao papel da aplicação: `grant autonomy_app to <papel> with inherit true;`. O papel não
   pode ter `BYPASSRLS`. O arquivo cria `autonomy_app`, sem login; ele vale para o servidor Postgres inteiro.
3. Importe só o módulo: `@desklabs/autonomy/effects`.
4. `executions` pede um segundo papel, com `BYPASSRLS`, usado só para reservar e recolher trabalho de
   todas as organizações. Numa instalação de uma organização só, o papel da aplicação basta.

Comece por `effects` no caminho que mais dói: uma chamada externa que hoje trata timeout como falha.

## O que custa

- **Postgres 16 ou mais novo**, por causa do `with inherit true`. Só o 17 foi exercitado.
- **Transação de verdade.** Cliente que fala com o banco por HTTP, sem transação, não serve.
- **A organização na sessão**, em `app.organization_id`. Quem isola de outro jeito precisa ligar os dois.
- **O trabalho vira passos com nome.** O handler roda do começo a cada retomada, então tudo o que não é
  repetível precisa estar dentro de um passo. É a mudança que mais pesa em código existente.
- **Mais escrita.** Cada passo são duas transações curtas; cada efeito, duas. Não foi medido sob carga.
- **Guarda e apagamento são do produto.** A aplicação não recebe `delete`. Guarde ponteiro, e não dado
  pessoal, em `events`; o corpo em `effects` some quando o efeito se resolve, e o recibo fica.
- **A API pode mudar** enquanto for 0.y. Fixe a versão.

## Ver funcionando

`npm run demo` conta, no terminal, a história de um [estúdio audiovisual](examples/estudio-audiovisual) que usa os
cinco módulos, morre no meio e conversa com um segundo produto. `npm run evaluate` roda os
[trinta cenários](evaluations) sobre ele. Os agentes do exemplo são funções fixas, sem modelo de linguagem.

## Mais

[`docs/extracoes.md`](docs/extracoes.md): de onde veio cada módulo e o que é dele. [`docs/adiados.md`](docs/adiados.md):
o que ficou de fora e o que faria entrar. [`decisions/`](decisions): por que é assim.
[`CONTRIBUTING.md`](CONTRIBUTING.md): rodar e mudar. Licença [MIT](LICENSE).
