-- O banco do segundo produto. Ele fala o Protocol e não usa a Autonomy.
create schema mural;
create table mural.links (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  token_hash text not null unique,
  granted text[] not null,
  events_url text,
  sealed_event_secret text not null,
  revoked_at timestamptz
);
create table mural.posts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  video_id text not null,
  title text not null,
  duration_seconds integer not null,
  correlation_id uuid,
  created_at timestamptz not null default clock_timestamp(),
  unique (organization_id, video_id)
);
create table mural.receipts (
  organization_id uuid not null,
  link_id uuid not null references mural.links,
  idempotency_key uuid not null,
  body text not null,
  receipt jsonb,
  primary key (link_id, idempotency_key)
);
create table mural.outbox (
  id uuid primary key,
  organization_id uuid not null,
  link_id uuid not null references mural.links,
  type text not null,
  body text not null,
  attempts integer not null default 0,
  next_at timestamptz not null default clock_timestamp(),
  delivered_at timestamptz
);

do $$
declare
  t text;
begin
  foreach t in array array['links', 'posts', 'receipts', 'outbox'] loop
    execute format('alter table mural.%I enable row level security', t);
    execute format('alter table mural.%I force row level security', t);
    execute format(
      'create policy organization_isolation on mural.%I
         using (organization_id = nullif(current_setting(''app.organization_id'', true), '''')::uuid)', t);
  end loop;
end
$$;
