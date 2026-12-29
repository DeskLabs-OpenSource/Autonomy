# Contribuir

Precisa de Node 22.18 ou mais novo (os testes rodam o TypeScript direto; quem só usa o pacote
compilado precisa de Node 22), pnpm 9 e um Postgres 16 ou 17 descartável com um superusuário. Nada pede credencial,
serviço pago ou acesso à DeskLabs. Se você usa Docker, este serve:

```sh
docker run -d --name autonomy-pg -p 127.0.0.1:5432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine
```

```sh
pnpm install
export TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres
pnpm verify   # tipos, testes, cenários e sabotagem; leva alguns minutos
```

Os testes criam e apagam bancos `autonomy_test_*` e deixam no servidor os papéis `autonomy_app`,
`autonomy_test_app` e `autonomy_test_system`. Não aponte para um servidor em uso.

`pnpm sabotage` copia o código para uma pasta temporária, quebra uma regra de cada vez e exige que o
teste dela caia. Depois faz o mesmo com os [cenários](evaluations). Mudou um trecho citado em
`evaluations/cenarios.json`, atualize-o lá: a sabotagem que não acha o trecho falha.

A CI do pull request roda tudo isso nos dois Postgres, sem segredo. Falha de segurança não vai em issue nem em pull
request: veja [`SECURITY.md`](SECURITY.md). O que você envia entra sob a licença [MIT](LICENSE).

Um PR por assunto, com commit no formato Conventional Commits. Diga o que você rodou e o que não rodou.
Mudança no SQL de um módulo já adotado precisa dizer como o produto migra.
