-- Staff override + per-type notice hours (Mike Dec 30 2026).
-- Run FIRST in Supabase Dashboard > SQL Editor (project
-- baby-central-registry), before deploying the updated appointments
-- Edge Function + staff page. Safe to re-run.
--
-- 1. notice_hours per appointment type: customers must book at
--    least this many hours ahead (default 4, same as before).
--    Staff edit it in Appointment types. 0 = same-day ok.
-- 2. staff_override on an appointment: staff booked/moved it with
--    "Staff override — book anyway" (inside notice hours, during
--    Mincha/blocked, after closing, or past full seats — Mike
--    Dec 30: all). The seat trigger skips override rows, so a
--    double-book actually saves. Normal rows are unchanged.

alter table public.appointment_types
  add column if not exists notice_hours numeric(6,2) not null default 4
    check (notice_hours >= 0 and notice_hours <= 168);

alter table public.appointments
  add column if not exists staff_override boolean not null default false;

-- Same seat trigger as appointments-seats-fix.sql, plus the
-- staff_override bypass at the top.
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

  -- Staff override (Mike Dec 30): book/move anyway, even past
  -- full seats or over a staff block. Only the staff backend
  -- (staff login) can set this flag.
  if new.status = 'booked' and coalesce(new.staff_override, false) then
    return new;
  end if;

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

  if exists (
    select 1 from public.appointments a
    where a.id <> new.id
      and a.status = 'blocked'
      and a.starts_at < new.busy_until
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

  with overlapping as (
    select greatest(a.starts_at, new.starts_at) as seg_start,
           least(a.busy_until, new.busy_until) as seg_end
    from public.appointments a
    where a.id <> new.id
      and a.status = 'booked'
      and (case when a.type_id in ('layette-90', 'layette-180')
                then 'layette' else a.type_id end) = v_group
      and a.starts_at < new.busy_until
      and a.busy_until > new.starts_at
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
  before insert or update of status, type_id, starts_at, busy_until,
    staff_override
  on public.appointments
  for each row execute function public.enforce_appointment_seats();

notify pgrst, 'reload schema';
