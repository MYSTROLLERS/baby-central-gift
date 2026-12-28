-- Staff back-to-back booking (Mike Dec 28 2026): staff-added
-- appointments may start exactly when the previous same-service
-- appointment ends (Dec 30 Layette ends 1:00 PM, next 3 hr starts
-- 1:00 PM). Online bookings keep the 15-minute buffer. Run FIRST
-- in Supabase SQL Editor, before deploying updated appointments
-- Edge Function + staff page. Safe to re-run.
-- Based on: Appointment seats per service (Mike Dec 24 2026).
-- Run FIRST in Supabase Dashboard > SQL Editor (project
-- baby-central-registry), before deploying the updated appointments
-- Edge Function. Safe to re-run.
--
-- Defaults: Layette 1 seat (both Layette lengths share the same
-- Layette seats), Gear 2, Registry 2, Furniture 2. Staff can edit
-- each number in the staff backend; new numbers apply to FUTURE
-- bookings / moves / length changes only. Existing appointments are
-- never moved or cancelled by a seat change.
--
-- This replaces the old no-overlap exclusion constraint with a
-- seat-count trigger. The trigger takes an advisory transaction lock
-- so two people tapping the last seat at the same moment cannot both
-- win. Staff block rows stay exclusive: no appointment may overlap a
-- block, and a block may not overlap any appointment. The busy range
-- includes the 15-minute buffer, same as before.

create table if not exists public.appointment_settings (
  id integer primary key check (id = 1),
  mincha_before_min integer not null default 20
    check (mincha_before_min between 0 and 240),
  mincha_minutes integer not null default 40
    check (mincha_minutes between 0 and 240),
  layette_seats integer not null default 1
    check (layette_seats between 1 and 10),
  gear_seats integer not null default 2
    check (gear_seats between 1 and 10),
  registry_seats integer not null default 2
    check (registry_seats between 1 and 10),
  furniture_seats integer not null default 2
    check (furniture_seats between 1 and 10),
  updated_at timestamptz not null default now(),
  updated_by text
);
alter table public.appointment_settings
  add column if not exists layette_seats integer not null default 1
    check (layette_seats between 1 and 10);
alter table public.appointment_settings
  add column if not exists gear_seats integer not null default 2
    check (gear_seats between 1 and 10);
alter table public.appointment_settings
  add column if not exists registry_seats integer not null default 2
    check (registry_seats between 1 and 10);
alter table public.appointment_settings
  add column if not exists furniture_seats integer not null default 2
    check (furniture_seats between 1 and 10);
insert into public.appointment_settings (id) values (1)
  on conflict (id) do nothing;
alter table public.appointment_settings enable row level security;
grant usage on schema public to service_role;
grant select, insert, update, delete
  on table public.appointment_settings to service_role;

-- Old rule: no two booked/blocked rows may overlap at all.
alter table public.appointments
  drop constraint if exists appointments_no_overlap;

create or replace function public.enforce_appointment_seats()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_layette integer := 1;
  v_gear integer := 2;
  v_registry integer := 2;
  v_furniture integer := 2;
  v_group text;
  v_capacity integer;
  v_max_concurrent integer := 0;
begin
  if new.status not in ('booked', 'blocked') then
    return new;
  end if;

  -- Serialize seat checks so the last seat cannot be won twice.
  perform pg_advisory_xact_lock(hashtext('baby-central-appointment-seats'));

  select layette_seats, gear_seats, registry_seats, furniture_seats
    into v_layette, v_gear, v_registry, v_furniture
    from public.appointment_settings
    where id = 1;
  if not found then
    v_layette := 1; v_gear := 2; v_registry := 2; v_furniture := 2;
  end if;

  if new.status = 'blocked' then
    if exists (
      select 1 from public.appointments a
      where a.id <> new.id
        and a.status in ('booked', 'blocked')
        and a.starts_at < new.busy_until
        and a.busy_until > new.starts_at
    ) then
      raise exception 'appointment seats full: block overlaps an appointment'
        using errcode = '23P01';
    end if;
    return new;
  end if;

  -- A staff block is exclusive for every service. Staff-added rows
  -- are checked to their actual end (no buffer), online to busy_until.
  if exists (
    select 1 from public.appointments a
    where a.id <> new.id
      and a.status = 'blocked'
      and a.starts_at < (case when new.source = 'staff'
                              then new.ends_at else new.busy_until end)
      and a.busy_until > new.starts_at
  ) then
    raise exception 'appointment seats full: blocked time'
      using errcode = '23P01';
  end if;

  v_group := case
    when new.type_id in ('layette-90', 'layette-180') then 'layette'
    else new.type_id
  end;
  v_capacity := case v_group
    when 'layette' then v_layette
    when 'gear' then v_gear
    when 'registry' then v_registry
    when 'furniture' then v_furniture
    else 1
  end;

  -- Highest number of same-service appointments busy at any one
  -- moment inside the new busy range. Staggered overlaps only stack
  -- when they are actually simultaneous; touching endpoints are free.
  with overlapping as (
    select greatest(a.starts_at, new.starts_at) as seg_start,
           least(case when new.source = 'staff' then a.ends_at
                      else a.busy_until end,
                 case when new.source = 'staff' then new.ends_at
                      else new.busy_until end) as seg_end
    from public.appointments a
    where a.id <> new.id
      and a.status = 'booked'
      and (case when a.type_id in ('layette-90', 'layette-180')
                then 'layette' else a.type_id end) = v_group
      and a.starts_at < (case when new.source = 'staff'
                              then new.ends_at else new.busy_until end)
      and (case when new.source = 'staff' then a.ends_at
                else a.busy_until end) > new.starts_at
  ), events as (
    select seg_start as at, 1 as delta from overlapping
    union all
    select seg_end as at, -1 as delta from overlapping
  ), running as (
    select sum(delta) over (order by at, delta) as concurrent
    from events
  )
  select coalesce(max(concurrent), 0) into v_max_concurrent from running;

  if v_max_concurrent >= v_capacity then
    raise exception 'appointment seats full for %', v_group
      using errcode = '23P01';
  end if;

  return new;
end;
$$;

drop trigger if exists appointments_enforce_seats on public.appointments;
create trigger appointments_enforce_seats
  before insert or update of status, type_id, starts_at, busy_until
  on public.appointments
  for each row execute function public.enforce_appointment_seats();

notify pgrst, 'reload schema';
