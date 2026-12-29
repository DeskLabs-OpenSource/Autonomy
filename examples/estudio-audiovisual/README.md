# Estúdio audiovisual

Demonstrador descartável da Autonomy com o DeskLabs Protocol. Um pedido vira plano, é delegado a três
agentes, sobrevive à morte do processo, passa por uma pessoa, é entregue e é publicado num segundo produto.

**Não é modelo de produto, e não é para copiar.** Os agentes são funções fixas, e nenhum modelo de
linguagem é chamado. O provedor de mídia, o segundo produto (Mural) e as pessoas são simulados.

```sh
pnpm install
export TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres   # superusuário de um Postgres descartável
npm run demo                 # com o Mural, cerca de 20 s
npm run demo -- --sem-par    # o mesmo estúdio, sozinho
```

Cada execução cria e apaga os próprios bancos. No fim, a linha do tempo sai do registro de eventos, e o
roteiro confere os números: se algo divergir, termina com erro.

## O que há aqui

| Arquivo | O que é |
|---|---|
| [`demo.ts`](demo.ts) | o roteiro: faz o papel das pessoas, do provedor e da rede |
| [`estudio/agents.ts`](estudio/agents.ts) | os agentes: direção, narrativa, recursos visuais, edição, distribuição e atendimento |
| [`estudio/estudio.ts`](estudio/estudio.ts) | pedir, decidir, vincular e receber evento |
| [`mural/mural.ts`](mural/mural.ts) | o segundo produto, em outro processo e outro banco. Não usa a Autonomy |
| [`provider.ts`](provider.ts) | o contrato com o provedor de mídia e o simulado |
| [`common/`](common) | o Protocol no fio, a transação e a cifra. Os dois produtos importam para o exemplo ficar curto |
| [`world.ts`](world.ts) | monta bancos, processos, vínculo e a rede que perde resposta |
| `vendor/protocol-0.1.0/` | schemas e verificador do Protocol, copiados do commit `e7d56ed`; `SOMAS` é conferida por teste |

## O contrato com o provedor

O estúdio só pede duas funções, `generate` e `find`, e três garantias: a mesma chave não gera outra mídia,
dá para consultar pela chave, e `unavailable` quer dizer que nada foi gerado. Um provedor real, como o
Higgsfield, seria outro adaptador; nenhum foi escrito nem suposto. Se ele não respeitar chave nem permitir
consulta, omita `key_ttl_seconds` e devolva `absence_is_proof: false`: a resposta perdida fica `unknown` e
espera uma pessoa.

## O que o exemplo simplifica

- Os papéis de banco são os dos testes, e os dois bancos ficam no mesmo servidor.
- O servidor MCP atende só `tools/list` e `tools/call`, por HTTP em `127.0.0.1`, sem HTTPS nem sessão.
- O Mural só tem efeito no próprio banco, então não tem ação de efeito incerto.
- Não há tela, limpeza por prazo nem alerta. As pendências ficam em `autonomy.pending_items`.
- Os manifestos declaram os perfis que o verificador confere. As exigências de prova manual não foram
  todas provadas, e `npm run evaluate` as lista como "não medido".
