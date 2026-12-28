-- Gift funnel counter (Mike Dec 28 2026): anonymous counts for
-- "Send to a friend" — started / searched / found / send / checkout /
-- paid. One row per browser session + step, so retries and reloads
-- never double-count a person. No names, cells, amounts or IPs.
-- Run FIRST in Supabase SQL Editor (project baby-central-registry),
-- before deploying the updated gift-money Edge Function + pages.
-- Safe to re-run.

create table if not exists public.gift_funnel_events (
  id uuid primary key default gen_random_uuid(),
  session_id text not null check (session_id ~ '^[A-Za-z0-9-]{8,64}$'),
  step text not null check (step in
    ('started','searched','found','send','checkout','paid')),
  created_at timestamptz not null default now(),
  unique (session_id, step)
);

create index if not exists gift_funnel_events_created_idx
  on public.gift_funnel_events (created_at);

alter table public.gift_funnel_events enable row level security;
grant usage on schema public to service_role;
grant select, insert, update, delete
  on table public.gift_funnel_events to service_role;

notify pgrst, 'reload schema';
