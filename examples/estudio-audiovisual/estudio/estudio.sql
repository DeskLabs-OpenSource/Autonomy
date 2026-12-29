-- As tabelas do próprio estúdio. Vem depois dos cinco arquivos de sql/ da Autonomy.
create schema estudio;
create table estudio.approvers (
  organization_id uuid not null default autonomy.current_organization(),
  person text not null,
  primary key (organization_id, person)
);
-- Memória do agente: preferência aprendida com uma pessoa, por organização. É do produto, e não da Autonomy.
create table estudio.memory (
  organization_id uuid not null default autonomy.current_organization(),
  key text not null,
  value jsonb not null,
  learned_from uuid not null,
  primary key (organization_id, key)
);
create table estudio.deliveries (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null default autonomy.current_organization(),
  execution_id uuid not null unique,
  approval_id uuid not null unique,
  content jsonb not null,
  post_id text,
  delivered_at timestamptz not null default clock_timestamp()
);
create table estudio.links (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null default autonomy.current_organization(),
  token_hash text not null unique,
  peer_url text not null,
  peer_source text not null,
  sealed_peer_token text not null,
  sealed_event_secret text not null,
  revoked_at timestamptz
);
-- O que o outro produto contou de volta. Uma linha por reação.
create table estudio.returns (
  event_id uuid primary key,
  organization_id uuid not null default autonomy.current_organization(),
  correlation_id uuid not null,
  resource_id text
);

alter table estudio.approvers enable row level security;
alter table estudio.memory enable row level security;
alter table estudio.deliveries enable row level security;
alter table estudio.links enable row level security;
alter table estudio.returns enable row level security;
create policy own_approvers on estudio.approvers using (organization_id = autonomy.current_organization());
create policy own_memory on estudio.memory using (organization_id = autonomy.current_organization());
create policy own_deliveries on estudio.deliveries using (organization_id = autonomy.current_organization());
create policy own_links on estudio.links using (organization_id = autonomy.current_organization());
create policy own_returns on estudio.returns using (organization_id = autonomy.current_organization());
