-- DeskLabs Autonomy 0.1.0, módulo effects. Copie como migration do seu produto.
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

-- Uma linha por operação lógica. Ela nasce antes da chamada, e nasce `unknown`: se o processo morrer
-- a qualquer momento depois disso, a linha já diz a verdade.
create table autonomy.effects (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null default autonomy.current_organization(),
  operation text not null check (operation <> ''),
  -- A que a operação se refere, quando quem pede não tem identidade própria (ver `operationFor`).
  slot text,
  seq integer,
  idempotency_key uuid not null default gen_random_uuid(),
  key_created_at timestamptz not null default clock_timestamp(),
  -- O corpo exato, só enquanto pode ser repetido. Resolvido o efeito, ficam a prova (hash) e o recibo.
  body text,
  body_hash text not null,
  -- Uma tentativa com esta chave ficou sem resposta. Enquanto for verdade, a recusa da tentativa seguinte
  -- não encerra a operação: a primeira pode ter chegado.
  in_doubt boolean not null default false,
  -- Até quando o receptor ainda pode começar o que já foi enviado; nulo se ele não garante prazo.
  expires_at timestamptz,
  outcome text not null default 'unknown' check (outcome in ('applied', 'not_applied', 'unknown')),
  attempts integer not null default 1,
  -- Quem está com a chamada no ar agora, e até quando se espera por ele.
  flight_token uuid,
  flight_expires_at timestamptz,
  receipt jsonb,
  reason text,
  resolved_by text check (resolved_by in ('response', 'query', 'person')),
  resolved_at timestamptz,
  -- Quando `on_applied` gravou o fato do produto; nulo num aplicado: ainda falta gravar.
  on_applied_at timestamptz,
  -- O que se soube de outra chave desta operação, em ordem. Outra chave com `applied`: saiu duas vezes.
  other_keys jsonb not null default '[]',
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (organization_id, operation),
  check ((outcome = 'unknown') = (body is not null)),
  check ((outcome = 'unknown') = (resolved_by is null)),
  check ((flight_token is null) = (flight_expires_at is null))
);
create index effects_unknown_idx on autonomy.effects (organization_id, updated_at) where outcome = 'unknown';
create index effects_slot_idx on autonomy.effects (organization_id, slot, seq) where slot is not null;

-- Aplicado é fato: nem um `update` à mão o desfaz, porque a operação voltaria a sair.
create function autonomy.effects_before_update() returns trigger language plpgsql as $$
begin
  if old.outcome = 'applied'
     and (new.outcome, new.receipt, new.idempotency_key, new.body_hash) is distinct from (old.outcome, old.receipt, old.idempotency_key, old.body_hash) then
    raise exception 'effect % is already applied', old.id using errcode = 'object_not_in_prerequisite_state';
  end if;
  return new;
end
$$;
create trigger effects_before_update before update on autonomy.effects
  for each row execute function autonomy.effects_before_update();

alter table autonomy.effects enable row level security;
alter table autonomy.effects force row level security;
create policy organization_isolation on autonomy.effects
  using (organization_id = autonomy.current_organization())
  with check (organization_id = autonomy.current_organization());

grant select, insert, update on autonomy.effects to autonomy_app;
