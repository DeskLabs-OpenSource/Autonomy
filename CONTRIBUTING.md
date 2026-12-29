# Contribuir

Precisa de Node 22.18 ou mais novo (os testes rodam o TypeScript direto; quem só usa o pacote
compilado precisa de Node 22), pnpm 9 e um Postgres 17 descartável com um superusuário.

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

Um PR por assunto, com commit no formato Conventional Commits. Diga o que você rodou e o que não rodou.
Mudança no SQL de um módulo já adotado precisa dizer como o produto migra.
