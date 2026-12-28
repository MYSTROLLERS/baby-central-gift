-- Appointment buffer control (Mike Dec 28 2026): staff set a break
-- after each appointment in the staff backend (presets 0/5/10/15 or
-- custom minutes). DEFAULT 0 = back-to-back online and staff, so
-- nothing changes on deploy (Dec 30 Layette ends 1:00 PM, next 3 hr
-- can still start 1:00 PM). Run FIRST in Supabase SQL Editor
-- (project baby-central-registry), before deploying the updated
-- appointments Edge Function + staff page. Safe to re-run: the
-- column is added with default 0 and an existing staff-set value is
-- never overwritten.
--
-- Existing bookings are unchanged: each booking snapshots
-- busy_until = ends_at + buffer at booking/move/change time.
-- Changing the setting only affects future bookings/moves/length
-- changes; starts_at/ends_at/busy_until of existing rows are never
-- touched here. The seat trigger below checks the busy range
-- (greatest(busy_until, ends_at)), so the next same-seat-group
-- appointment cannot start until the buffer is over, and a new
-- booking's buffer cannot run into the next appointment or a staff
-- block. Staff blocks stay exclusive on actual overlap (a block may
-- sit inside a buffer break; it blocks that time itself).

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
  buffer_minutes integer not null default 0
    check (buffer_minutes between 0 and 240),
  updated_at timestamptz not null default now(),
  updated_by text
);
alter table public.appointment_settings
  add column if not exists buffer_minutes integer not null default 0
    check (buffer_minutes between 0 and 240);
insert into public.appointment_settings (id) values (1)
  on conflict (id) do nothing;
alter table public.appointment_settings enable row level security;
grant usage on schema public to service_role;
grant select, insert, update, delete
  on table public.appointment_settings to service_role;

-- Types table (created by appointments-types-fix.sql; repeated here
-- so this file stands alone for the trigger's group/capacity lookup).
create table if not exists public.appointment_types (
  id text primary key check (id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  label text not null check (char_length(btrim(label)) between 1 and 80),
  blurb text not null default ''
    check (char_length(blurb) <= 300),
  minutes integer not null check (minutes between 15 and 480),
  seats integer not null default 1 check (seats between 1 and 10),
  seat_group text not null check (seat_group ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  show_to_customers boolean not null default true,
  sort_order integer not null default 100,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by text,
  updated_by text
);
alter table public.appointment_types enable row level security;
grant select, insert, update, delete
  on table public.appointment_types to service_role;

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
  v_new_busy timestamptz;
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

  -- Busy end = actual end + buffer snapshot (API sets busy_until;
  -- never let a stale busy_until shorten the actual appointment).
  v_new_busy := greatest(new.busy_until, new.ends_at);

  if new.status = 'blocked' then
    -- A block is exclusive on ACTUAL overlap; it may sit inside a
    -- buffer break after an appointment.
    if exists (
      select 1 from public.appointments a
      where a.id <> new.id
        and a.status in ('booked', 'blocked')
        and a.starts_at < new.ends_at
        and a.ends_at > new.starts_at
    ) then
      raise exception 'appointment seats full: block overlaps an appointment'
        using errcode = '23P01';
    end if;
    return new;
  end if;

  -- A staff block is exclusive for every service, including the new
  -- booking's buffer: busy range may not run into a block.
  if exists (
    select 1 from public.appointments a
    where a.id <> new.id
      and a.status = 'blocked'
      and a.starts_at < v_new_busy
      and a.ends_at > new.starts_at
  ) then
    raise exception 'appointment seats full: blocked time'
      using errcode = '23P01';
  end if;

  -- Group + capacity from the editable types table first.
  select seat_group, seats into v_group, v_capacity
    from public.appointment_types
    where id = new.type_id;
  if not found or v_group is null then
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
  end if;

  -- Highest number of same-seat-group appointments busy (actual +
  -- buffer snapshot) at any one moment inside the new busy range;
  -- touching endpoints are free (buffer 0 = back-to-back).
  with overlapping as (
    select greatest(a.starts_at, new.starts_at) as seg_start,
           least(greatest(a.busy_until, a.ends_at), v_new_busy) as seg_end
    from public.appointments a
    left join public.appointment_types t on t.id = a.type_id
    where a.id <> new.id
      and a.status = 'booked'
      and coalesce(t.seat_group,
            case when a.type_id in ('layette-90', 'layette-180')
                 then 'layette' else a.type_id end) = v_group
      and a.starts_at < v_new_busy
      and greatest(a.busy_until, a.ends_at) > new.starts_at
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
  before insert or update of status, type_id, starts_at, ends_at, busy_until
  on public.appointments
  for each row execute function public.enforce_appointment_seats();

notify pgrst, 'reload schema';
