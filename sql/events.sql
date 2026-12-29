-- DeskLabs Autonomy 0.1.0, módulo events. Copie como migration do seu produto.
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

create table autonomy.events (
  position bigint generated always as identity primary key,
  id uuid not null default gen_random_uuid(),
  organization_id uuid not null default autonomy.current_organization(),
  source text not null default 'local',
  type text not null check (type <> ''),
  subject text,
  data jsonb not null default '{}',
  correlation_id uuid not null,
  causation_id uuid,
  hop integer not null default 0 check (hop >= 0),
  occurred_at timestamptz not null default clock_timestamp(),
  recorded_at timestamptz not null default clock_timestamp(),
  unique (organization_id, source, id)
);
create index events_correlation_idx on autonomy.events (organization_id, correlation_id, position);
create index events_subject_idx on autonomy.events (organization_id, subject, position) where subject is not null;

alter table autonomy.events enable row level security;
alter table autonomy.events force row level security;
create policy organization_isolation on autonomy.events
  using (organization_id = autonomy.current_organization())
  with check (organization_id = autonomy.current_organization());

-- Só de acréscimo por permissão: ninguém recebe update, delete nem truncate. O expurgo por prazo é
-- do dono da tabela, numa função do produto.
revoke all on autonomy.events from public, autonomy_app;
grant select, insert on autonomy.events to autonomy_app;
