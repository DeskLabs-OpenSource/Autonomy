-- DeskLabs Autonomy 0.1.0, módulo executions. Copie como migration do seu produto.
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

create table autonomy.executions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null default autonomy.current_organization(),
  -- `kind` diz que código roda; `agent`, quem responde por ela; `goal`, para quê.
  kind text not null check (kind <> ''),
  agent text not null check (agent <> ''),
  -- A versão da definição do agente (instrução, modelo, ferramentas), no formato do produto.
  agent_version text,
  goal text not null check (goal <> ''),
  input jsonb not null default '{}',
  state text not null default 'submitted'
    check (state in ('submitted', 'working', 'input_required', 'completed', 'failed', 'canceled', 'rejected')),
  -- O efeito no mundo, separado do estado do trabalho: quem começou e não terminou não sabe.
  outcome text not null default 'not_applied' check (outcome in ('applied', 'not_applied', 'unknown')),
  -- O próximo passo e o instante dele. Esperando uma pessoa, `run_at` é o prazo da espera.
  next_step text default 'start',
  run_at timestamptz,
  waiting_for text,
  -- Efeitos começados e ainda sem desfecho conhecido: enquanto houver um, ninguém diz que terminou bem.
  open_effects text[] not null default '{}',
  result jsonb,
  error text,
  -- Quem encerrou por regra pediu que alguém visse; `failed` abre pendência sempre.
  needs_person boolean not null default false,
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 3 check (max_attempts > 0),
  max_steps integer not null default 100 check (max_steps > 0),
  lease_token uuid,
  lease_expires_at timestamptz,
  -- Até quando a batida pode renovar a reserva: um processo vivo e travado também perde a vez.
  run_limit_at timestamptz,
  deadline_at timestamptz not null,
  cancel_requested_at timestamptz,
  dedupe_key text,
  correlation_id uuid not null,
  causation_id uuid,
  hop integer not null default 0 check (hop >= 0),
  -- De onde sai a identidade dos efeitos. Refazer uma execução mantém a da primeira.
  operation_id uuid not null,
  retry_of uuid,
  -- EXPERIMENTAL: delegação.
  root_id uuid not null,
  parent_id uuid,
  depth integer not null default 0 check (depth >= 0),
  max_depth integer not null default 3,
  lineage text[] not null default '{}',
  budget_unit text,
  budget_limit bigint check (budget_limit between 0 and 9007199254740991),
  budget_delegated bigint not null default 0,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  started_at timestamptz,
  finished_at timestamptz,
  unique (organization_id, id),
  unique (organization_id, dedupe_key),
  unique (organization_id, retry_of),
  foreign key (organization_id, parent_id) references autonomy.executions (organization_id, id) on delete cascade,
  constraint live_has_next_step check (state in ('completed', 'failed', 'canceled', 'rejected') or (next_step <> '' and next_step is not null and run_at is not null)),
  constraint working_has_lease check ((state = 'working') = (lease_token is not null and lease_expires_at is not null and run_limit_at is not null)),
  constraint waiting_says_for_what check (state <> 'input_required' or waiting_for is not null),
  constraint terminal_has_end check ((state in ('completed', 'failed', 'canceled', 'rejected')) = (finished_at is not null)),
  constraint completed_knows_outcome check (state <> 'completed' or outcome <> 'unknown'),
  constraint ended_well_knows_every_effect check (state not in ('completed', 'rejected') or open_effects = '{}'),
  constraint rejected_did_nothing check (state <> 'rejected' or outcome = 'not_applied'),
  constraint within_depth check (depth <= max_depth),
  constraint slice_within_limit check (budget_delegated >= 0 and budget_delegated <= coalesce(budget_limit, 0)),
  constraint budget_has_unit check ((budget_unit is null) = (budget_limit is null))
);
create index executions_ready_idx on autonomy.executions (run_at, created_at) where state in ('submitted', 'input_required');
create index executions_lease_idx on autonomy.executions (lease_expires_at) where state = 'working';
create index executions_deadline_idx on autonomy.executions (deadline_at) where state in ('submitted', 'input_required');
create index executions_parent_idx on autonomy.executions (organization_id, parent_id) where parent_id is not null;

-- O resultado de cada passo já dado. Retomar é ler daqui em vez de fazer de novo.
create table autonomy.execution_steps (
  organization_id uuid not null,
  execution_id uuid not null,
  name text not null,
  output jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (execution_id, name),
  foreign key (organization_id, execution_id) references autonomy.executions (organization_id, id) on delete cascade
);

-- O que parou e precisa de uma pessoa. Uma por execução.
create table autonomy.pending_items (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  execution_id uuid not null unique,
  reason text not null,
  created_at timestamptz not null default clock_timestamp(),
  resolved_at timestamptz,
  resolved_by text,
  resolution text,
  foreign key (organization_id, execution_id) references autonomy.executions (organization_id, id) on delete cascade,
  check ((resolved_at is null) = (resolved_by is null))
);
create index pending_items_open_idx on autonomy.pending_items (organization_id, created_at) where resolved_at is null;

-- As regras que valem por qualquer caminho moram aqui: estado final não muda, pedido de cancelamento
-- impede a volta para a fila, a reserva acaba junto com o trabalho, e efeito sem desfecho é `unknown`.
create function autonomy.executions_before_update() returns trigger language plpgsql as $$
begin
  if old.state in ('completed', 'failed', 'canceled', 'rejected') then
    raise exception 'execution % is already %', old.id, old.state using errcode = 'object_not_in_prerequisite_state';
  end if;
  if new.cancel_requested_at is not null and new.state in ('submitted', 'input_required') then
    new.state := 'canceled';
  end if;
  if new.state <> 'working' then
    new.lease_token := null;
    new.lease_expires_at := null;
    new.run_limit_at := null;
  end if;
  if new.state in ('completed', 'failed', 'canceled', 'rejected') then
    new.next_step := null;
    new.run_at := null;
    new.waiting_for := null;
    new.finished_at := new.updated_at;
    if new.open_effects <> '{}' and new.state in ('failed', 'canceled') then
      new.outcome := 'unknown';
    end if;
  end if;
  return new;
end
$$;
create trigger executions_before_update before update on autonomy.executions
  for each row execute function autonomy.executions_before_update();

-- Na mesma transação do fim: a pendência de quem falhou ou pediu uma pessoa, o cancelamento dos filhos que ficaram e o
-- despertar do pai que esperava o último filho.
create function autonomy.executions_after_end() returns trigger language plpgsql as $$
begin
  if new.state = 'failed' or new.needs_person then
    insert into autonomy.pending_items (organization_id, execution_id, reason, created_at)
    values (new.organization_id, new.id, coalesce(new.error, new.state), new.updated_at);
  end if;

  update autonomy.executions
     set cancel_requested_at = new.updated_at, updated_at = new.updated_at,
         state = case when state = 'working' then 'working' else 'canceled' end
   where organization_id = new.organization_id and parent_id = new.id
     and state in ('submitted', 'working', 'input_required') and cancel_requested_at is null;

  if new.parent_id is not null then
    update autonomy.executions p
       set state = 'submitted', run_at = new.updated_at, updated_at = new.updated_at
     where p.organization_id = new.organization_id and p.id = new.parent_id
       and p.state = 'input_required' and p.waiting_for like 'children:%'
       and not exists (
         select 1 from autonomy.executions c
          where c.organization_id = p.organization_id and c.parent_id = p.id and c.state in ('submitted', 'working', 'input_required'));
  end if;
  return null;
end
$$;
create trigger executions_after_end after update on autonomy.executions
  for each row when (old.state is distinct from new.state and new.state in ('completed', 'failed', 'canceled', 'rejected')) execute function autonomy.executions_after_end();

do $$
declare
  t text;
begin
  foreach t in array array['executions', 'execution_steps', 'pending_items'] loop
    execute format('alter table autonomy.%I enable row level security', t);
    execute format('alter table autonomy.%I force row level security', t);
    execute format(
      'create policy organization_isolation on autonomy.%I
         using (organization_id = autonomy.current_organization())
         with check (organization_id = autonomy.current_organization())', t);
  end loop;
end
$$;

grant select, insert, update on autonomy.executions, autonomy.pending_items to autonomy_app;
grant select, insert on autonomy.execution_steps to autonomy_app;
