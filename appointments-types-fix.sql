-- Appointment types control (Mike Dec 28 2026): staff can add/edit
-- appointment names, duration, seats, and show/hide to customers in
-- the staff backend. Run FIRST in Supabase SQL Editor (project
-- baby-central-registry), before deploying the updated appointments
-- Edge Function + staff/customer pages. Safe to re-run: seeds use
-- ON CONFLICT DO NOTHING, so re-running never overwrites staff edits.
--
-- Existing bookings are unchanged: appointments.type_label snapshots
-- the name as booked (backfilled below with the current names), and
-- starts_at/ends_at are never touched by a type edit. Hiding a type
-- only stops NEW customer bookings; staff can still book/move it and
-- existing customers can still confirm/move/cancel.
-- Seats: each type has seats; both Layette lengths share the
-- 'layette' seat group (editing one updates the group in the API).
-- No buffer (Mike Dec 28): trigger checks actual ends_at for all.

-- Legacy settings singleton (Mincha + old seat numbers). Created here
-- too so this file stands alone; the type seeds read current seats.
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
insert into public.appointment_settings (id) values (1)
  on conflict (id) do nothing;
alter table public.appointment_settings enable row level security;
grant usage on schema public to service_role;
grant select, insert, update, delete
  on table public.appointment_settings to service_role;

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

-- Seed the 5 current types with the CURRENT seat numbers from
-- appointment_settings, so nothing changes on deploy.
insert into public.appointment_types
  (id, label, blurb, minutes, seats, seat_group, show_to_customers, sort_order)
select v.id, v.label, v.blurb, v.minutes,
  coalesce((select case v.seat_group
      when 'layette' then layette_seats
      when 'gear' then gear_seats
      when 'registry' then registry_seats
      when 'furniture' then furniture_seats end
    from public.appointment_settings where id = 1), v.default_seats),
  v.seat_group, true, v.sort_order
from (values
  ('layette-90', 'Layette Clothing — 1 Hr 30 Min (1 gender)',
   'In-person layette appointment at Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223.',
   90, 1, 'layette', 10),
  ('layette-180', 'Layette Clothing — 3 Hr (2 genders)',
   'In-person layette appointment at Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223.',
   180, 1, 'layette', 20),
  ('gear', 'Gear Consult — 1 Hr',
   'Strollers, car seats and gear, in person at Baby Central.',
   60, 2, 'gear', 30),
  ('registry', 'Registry Consult — 1 Hr',
   'Build your baby registry with us in person at Baby Central.',
   60, 2, 'registry', 40),
  ('furniture', 'Furniture Consult — 1 Hr',
   'Nursery furniture, in person at Baby Central.',
   60, 2, 'furniture', 50)
) as v(id, label, blurb, minutes, default_seats, seat_group, sort_order)
on conflict (id) do nothing;
alter table public.appointment_settings enable row level security;
grant usage on schema public to service_role;
grant select, insert, update, delete
  on table public.appointment_settings to service_role;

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

-- Seed the 5 current types with the CURRENT seat numbers from
-- appointment_settings, so nothing changes on deploy.
insert into public.appointment_types
  (id, label, blurb, minutes, seats, seat_group, show_to_customers, sort_order)
values
  ('layette-90', 'Layette Clothing — 1 Hr 30 Min (1 gender)',
   'In-person layette appointment at Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223.',
   90, coalesce((select layette_seats from public.appointment_settings where id = 1), 1),
   'layette', true, 10),
  ('layette-180', 'Layette Clothing — 3 Hr (2 genders)',
   'In-person layette appointment at Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223.',
   180, coalesce((select layette_seats from public.appointment_settings where id = 1), 1),
   'layette', true, 20),
  ('gear', 'Gear Consult — 1 Hr',
   'Strollers, car seats and gear, in person at Baby Central.',
   60, coalesce((select gear_seats from public.appointment_settings where id = 1), 2),
   'gear', true, 30),
  ('registry', 'Registry Consult — 1 Hr',
   'Build your baby registry with us in person at Baby Central.',
   60, coalesce((select registry_seats from public.appointment_settings where id = 1), 2),
   'registry', true, 40),
  ('furniture', 'Furniture Consult — 1 Hr',
   'Nursery furniture, in person at Baby Central.',
   60, coalesce((select furniture_seats from public.appointment_settings where id = 1), 2),
   'furniture', true, 50)
on conflict (id) do nothing;

-- Name snapshot on each booking, as booked. Backfill existing rows
-- with the names they were booked under; never overwrite a snapshot.
alter table public.appointments
  add column if not exists type_label text;
update public.appointments a
set type_label = t.label
from public.appointment_types t
where t.id = a.type_id and a.type_label is null;

-- Seat trigger: capacity + seat group now come from
-- appointment_types (new staff-added types included), with the old
-- hard-coded groups/settings as fallback for legacy rows. Actual
-- ends_at only, no buffer. Staff blocks stay exclusive.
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
        and a.starts_at < new.ends_at
        and a.ends_at > new.starts_at
    ) then
      raise exception 'appointment seats full: block overlaps an appointment'
        using errcode = '23P01';
    end if;
    return new;
  end if;

  -- A staff block is exclusive for every service.
  if exists (
    select 1 from public.appointments a
    where a.id <> new.id
      and a.status = 'blocked'
      and a.starts_at < new.ends_at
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

  -- Highest number of same-seat-group appointments busy at any one
  -- moment inside the new actual range; touching endpoints are free.
  with overlapping as (
    select greatest(a.starts_at, new.starts_at) as seg_start,
           least(a.ends_at, new.ends_at) as seg_end
    from public.appointments a
    left join public.appointment_types t on t.id = a.type_id
    where a.id <> new.id
      and a.status = 'booked'
      and coalesce(t.seat_group,
            case when a.type_id in ('layette-90', 'layette-180')
                 then 'layette' else a.type_id end) = v_group
      and a.starts_at < new.ends_at
      and a.ends_at > new.starts_at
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
