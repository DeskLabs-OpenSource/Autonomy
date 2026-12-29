-- DeskLabs Autonomy 0.1.0, módulo approvals. Copie como migration do seu produto.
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

create table autonomy.approvals (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null default autonomy.current_organization(),
  -- O que vai rodar, e exatamente com o quê. É o que a tela mostra, inteiro.
  action text not null check (action <> ''),
  content text not null,
  content_hash text not null,
  requested_by text not null check (requested_by <> ''),
  correlation_id uuid not null,
  state text not null default 'pending' check (state in ('pending', 'approved', 'denied', 'expired', 'canceled')),
  requested_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  decided_at timestamptz,
  decided_by text,
  reason text,
  consumed_at timestamptz,
  consumed_by text,
  check (expires_at > requested_at),
  check (state not in ('approved', 'denied') or (decided_at is not null and decided_by <> '')),
  -- Quem pede não aprova o próprio pedido.
  check (state <> 'approved' or decided_by <> requested_by),
  check (consumed_at is null or state = 'approved')
);
create index approvals_pending_idx on autonomy.approvals (organization_id, expires_at) where state = 'pending';

-- Decisão não muda e uso não volta, nem com um `update` à mão. Só o aprovado e não gasto pode ser revogado.
create function autonomy.approvals_before_update() returns trigger language plpgsql as $$
begin
  if old.state in ('denied', 'expired', 'canceled') or old.consumed_at is not null
     or (old.state = 'approved' and (new.state not in ('approved', 'canceled') or (new.decided_at, new.decided_by) is distinct from (old.decided_at, old.decided_by))) then
    raise exception 'approval % is already %', old.id, case when old.consumed_at is null then old.state else 'consumed' end using errcode = 'object_not_in_prerequisite_state';
  end if;
  return new;
end
$$;
create trigger approvals_before_update before update on autonomy.approvals
  for each row execute function autonomy.approvals_before_update();

alter table autonomy.approvals enable row level security;
alter table autonomy.approvals force row level security;
create policy organization_isolation on autonomy.approvals
  using (organization_id = autonomy.current_organization())
  with check (organization_id = autonomy.current_organization());

-- Por permissão: um pedido nasce pendente, e o conteúdo e o prazo não mudam depois de pedidos.
revoke all on autonomy.approvals from public, autonomy_app;
grant select on autonomy.approvals to autonomy_app;
grant insert (action, content, content_hash, requested_by, correlation_id, requested_at, expires_at) on autonomy.approvals to autonomy_app;
grant update (state, decided_at, decided_by, reason, consumed_at, consumed_by) on autonomy.approvals to autonomy_app;
