# 0001: uma biblioteca sobre o Postgres do produto, e não um serviço

- **Estado:** aceita
- **Data:** 2026-12-29
- **Quem decidiu:** construtor da fundação

## Contexto

Os dois produtos rodam na VPS de quem os instala, já têm Postgres e resolveram, cada um do seu jeito, os
mesmos problemas de execução. Cada produto precisa seguir funcionando sem o outro e sem a DeskLabs.

## Decisão

Funções TypeScript que recebem a consulta do produto, dentro da transação dele, e um arquivo SQL por
módulo, copiado como migration. Sem dependência de runtime. Cada módulo funciona sem o SQL dos outros.

As permissões vão para um papel sem login, `autonomy_app`, e o produto o concede ao papel que já usa. Assim
o SQL é copiado sem edição. A organização vem de `app.organization_id`, e nenhuma função a recebe.

## Alternativas descartadas

| Alternativa | Por que não |
|---|---|
| Motor de workflow pronto | Traz servidor ou esquema próprio, e não deixa gravar o fato do produto e a marca do passo na mesma transação que o produto já abriu |
| Serviço comum entre produtos | Uma queda dele pararia todos; contraria a independência na instalação |
| Criar as tabelas em tempo de execução | A aplicação precisaria de permissão para mudar o esquema |
| Receber o nome do papel por parâmetro no SQL | Cada produto editaria cinco arquivos, e a comparação com a versão nova se perderia |

## Consequências

**Boas:**

- O efeito no banco do produto e o registro dele confirmam ou somem juntos.
- Dá para adotar um módulo e parar aí.

**Custos:**

- Cada produto carrega e migra a própria cópia do SQL. Correção de um módulo chega por migration, produto a produto.
- `autonomy_app` vale para o servidor Postgres inteiro, e exige Postgres 16 para a herança por concessão.

## Quando rever

Se aparecer um produto sem Postgres, ou se dois produtos deixarem de aplicar a mesma correção de SQL.
