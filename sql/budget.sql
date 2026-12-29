-- DeskLabs Autonomy 0.1.0, módulo budget. Copie como migration do seu produto.
-- Exige Postgres 16 ou mais novo. Não depende do SQL de nenhum outro módulo.

-- [preâmbulo] idêntico nos cinco arquivos; rodar de novo não muda nada.
create schema if not exists autonomy;
do $$
begin
  create role autonomy_app nologin nosuperuser nobypassrls nocreatedb nocreaterole;
exception when duplicate_object or unique_violation then
  null;
end
$$;
grant usage on schema autonomy to autonomy_app;
-- Uma configuração local volta a ser texto vazio na conexão reaproveitada do pool: o nullif faz
-- disso "nenhuma organização", em vez de erro de conversão.
create or replace function autonomy.current_organization() returns uuid
  language sql stable as $$ select nullif(current_setting('app.organization_id', true), '')::uuid $$;
-- [fim do preâmbulo]

-- Um limite por escopo e unidade: `mes/2026-12`, `execucao/<id>`. Quem define o escopo é o produto.
create table autonomy.budgets (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null default autonomy.current_organization(),
  scope text not null check (scope <> ''),
  unit text not null check (unit <> ''),
  -- 9007199254740991 é o maior inteiro exato em JavaScript.
  limit_amount bigint not null check (limit_amount between 0 and 9007199254740991),
  reserved bigint not null default 0 check (reserved >= 0),
  -- Pode passar do limite: a reserva é estimativa, e o que foi gasto de verdade se registra.
  spent bigint not null default 0 check (spent >= 0),
  updated_at timestamptz not null default clock_timestamp(),
  unique (organization_id, scope, unit),
  unique (organization_id, id)
);

create table autonomy.budget_reservations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null default autonomy.current_organization(),
  budget_id uuid not null,
  -- A operação que gasta. A mesma chave não reserva duas vezes.
  key text not null check (key <> ''),
  amount bigint not null check (amount between 0 and 9007199254740991),
  state text not null default 'reserved' check (state in ('reserved', 'settled', 'released')),
  spent bigint check (spent >= 0),
  created_at timestamptz not null default clock_timestamp(),
  closed_at timestamptz,
  unique (organization_id, budget_id, key),
  foreign key (organization_id, budget_id) references autonomy.budgets (organization_id, id) on delete cascade,
  check ((state = 'reserved') = (closed_at is null)),
  check ((state = 'settled') = (spent is not null))
);

alter table autonomy.budgets enable row level security;
alter table autonomy.budgets force row level security;
create policy organization_isolation on autonomy.budgets
  using (organization_id = autonomy.current_organization())
  with check (organization_id = autonomy.current_organization());
alter table autonomy.budget_reservations enable row level security;
alter table autonomy.budget_reservations force row level security;
create policy organization_isolation on autonomy.budget_reservations
  using (organization_id = autonomy.current_organization())
  with check (organization_id = autonomy.current_organization());

grant select, insert, update on autonomy.budgets, autonomy.budget_reservations to autonomy_app;
