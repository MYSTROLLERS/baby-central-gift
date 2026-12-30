// Baby Central appointment calendar — Supabase Edge Function (Deno/TS).
// Mike Dec 24 2026: own calendar to replace Calendly (cancel Calendly
// only AFTER this is live and tested). Customer books online, staff
// backend sees it instantly, staff get an EMAIL when booked. Customer
// gets NO email and there is NO email field (Mike Dec 24): phone is
// required and the customer confirmation is a TEXT, queued for staff
// to send manually (same pattern as gift recipient texts; Ikeono
// automation is off, Telnyx still test mode).
//
// Reuses existing project patterns: gift_staff_sessions (same staff
// username/password login as gift staff page), Resend env
// (RESEND_API_KEY / GIFT_EMAIL_FROM), kiosk_audit for rate limits.
// New table: sql/appointments-migration.sql (run FIRST).
// Seats (Mike Dec 24): Layette has 1 seat; Gear, Registry, and
// Furniture have 2 seats each. Staff can edit seats per service for
// FUTURE bookings. A Postgres trigger (advisory-locked) enforces the
// seat count on the busy range (appointment + staff-set buffer,
// default 0; Mike Dec 28), so two
// people tapping the last seat cannot both win. Staff blocks remain
// exclusive: no appointment may overlap a block.
//
// Actions (POST JSON {action,...}):
//   health | config | availability {date, typeId}
//   book {typeId, startsAt, name, phone, note}
//   manage {token} | manage-confirm {token} | manage-cancel {token}
//   manage-reschedule {token, startsAt}
//   manage-change-type {token, typeId}       (keep same start)
//   staff-list {staffToken, from, to}        (staff login)
//   staff-add {staffToken, typeId, startsAt, name, phone, note}
//   staff-block {staffToken, startsAt, endsAt, note}
//   staff-cancel {staffToken, id}            (also deletes a block)
//   staff-reschedule {staffToken, id, startsAt}
//   staff-change-type {staffToken, id, typeId} (keep same start)
//   staff-mark-text-sent {staffToken, id}
//   staff-mark-reminder-sent {staffToken, id}
//   staff-needs-action {staffToken}  (gift staff Needs action box)
//   staff-mincha-settings {staffToken, beforeMinutes, durationMinutes}
//   staff-seat-settings {staffToken, layetteSeats, gearSeats,
//     registrySeats, furnitureSeats}  (future bookings only; legacy,
//     syncs the types table seat groups)
//   staff-type-save {staffToken, id?, label, minutes, seats,
//     showToCustomers, blurb, noticeHours}  (add/edit types;
//     noticeHours = minimum hours ahead customers must book)
//   staff-type-delete-check {staffToken, id} (counts + canDelete)
//   staff-type-delete {staffToken, id, confirm:"DELETE"}
//     (Mike Dec 30 safeguards: staff only; blocked while upcoming
//     booked appointments use the type; last type cannot be deleted;
//     past/cancelled rows keep their booked type_label snapshot)
//   Staff override (Mike Dec 30): staff-add / staff-reschedule /
//   availability with a valid staffToken + override:true may book
//   inside the notice window, during Mincha/blocked times, after
//   closing, and past full seats (double-book). Customer paths
//   never accept override. SQL first:
//   sql/appointments-override-notice-fix.sql
//   staff-buffer-settings {staffToken, bufferMinutes}
//     (break after each appointment, default 0; future bookings)
//   staff-block-rule-save {staffToken, id?, label, repeat, startDate,
//     endDate, weekdays, startMinutes, endMinutes}  (once|daily|weekly)
//   staff-block-rule-delete {staffToken, id}
//   reminder-email-check (cron secret header x-appt-cron-secret)
// Day-before reminder (Mike Dec 24): staff page queues tomorrow's
// appointments for a reminder text (manual send, same as booking text);
// the text links to the customer page, where a big Confirm button sets
// confirmed_at and the staff card then shows green "Customer confirmed".
// Moving an appointment resets confirmed + reminder for the new date.
// Change type/length (Mike Dec 24): staff AND customer can switch e.g.
// Layette 1.5 hr -> 3 hr keeping the same start time. The new busy range
// (actual length + current buffer) is conflict-checked against every other
// booked/blocked row first; on overlap NOTHING changes and the caller is
// told to move first. The DB seat trigger is the final guard.
// Needs action box (Mike Dec 24): 24 hours before the appointment it
// also appears in the gift staff "Needs action" box (staff-needs-action)
// until the reminder text is marked sent or the customer confirms.
// The staff reminder EMAIL below is unchanged.
// Staff reminder email (Mike Dec 24): pg_cron polls every 15 min; when an
// appointment is within 24 hours and the reminder text is still pending,
// staff get ONE email listing who to text (exact text included). Never
// during Shabbat/Yom Tov blackout (held, sent after havdalah if the
// appointment is still ahead); fail closed if hebcal cannot be checked.
// Staff list includes a customer change/cancel link box (Mike Dec 24);
// the same link is included in the staff-sent confirmation text.
// Mincha block (Mike Dec 24): EVERY day, no appointment may overlap
// the Mincha window around Brooklyn sunset. Default 20 minutes before
// sunset for 40 minutes (sunset-20 to sunset+20); staff can edit both
// numbers in the staff backend and they persist in appointment_settings
// for FUTURE bookings (existing bookings are never moved). Sunset from
// Hebcal zmanim for the store coordinates, cached per date. Applies to
// availability slots, online + staff booking, moves, and change
// type/length. If Hebcal or the settings cannot be checked, fail closed
// (no slots / no booking) rather than book into Mincha.
// Blocked times setup (Mike Dec 24): staff add one-time, every-day, or
// every-week blocked times (appointment_block_rules), editable and
// deletable in the staff backend. They block future availability /
// booking / moves / length changes; existing appointments do not move.
// Seats per service (Mike Dec 24): Layette 1 seat (both lengths share
// the same Layette seats), Gear 2, Registry 2, Furniture 2. Staff can
// edit each number in the staff backend; the new numbers apply to
// future bookings/moves/length changes only and never move or cancel
// existing appointments. Different services have separate seats, so
// e.g. 2 Gear + 2 Registry can run at the same time, but a 3rd Gear
// cannot. Buffer (Mike Dec 28): staff set a break after each
// appointment in the staff backend (appointment_settings
// .buffer_minutes, presets 0/5/10/15 or custom, DEFAULT 0 =
// back-to-back online and staff). Each new/moved/changed booking
// snapshots busy_until = ends_at + buffer at that moment, so
// changing the setting never moves or stretches existing bookings;
// it applies to future bookings/moves/length changes only. The
// seat trigger and availability check the busy range, so the next
// same-seat appointment cannot start until the buffer is over, and
// a new booking's buffer cannot run into the next appointment,
// a staff block, or Mincha.
// Appointment types (Mike Dec 28): staff add/edit name, duration,
// seats, and show/hide in the staff backend (appointment_types table,
// sql/appointments-types-fix.sql). Customer page, staff page,
// availability, booking, change-type, texts and staff emails all read
// the same table. Existing bookings are unchanged: each row snapshots
// type_label as booked and keeps its starts_at/ends_at (a move keeps
// the booked length, even if the type duration was edited since).
// Hidden types stop NEW customer bookings only; staff can still book
// them and existing customers can still confirm/move/cancel. Delete
// (Mike Dec 30, sample approved): staff may delete any type incl. the
// original styles, but only with typed DELETE, never the last type,
// and never while an upcoming booked appointment uses it (that row
// could no longer be moved/type-changed). Past/cancelled rows keep
// their type_label snapshot, so history still shows the booked name.

import { createClient } from "jsr:@supabase/supabase-js@2";

const env = (k: string) => Deno.env.get(k) ?? "";
const SUPABASE_URL = env("SUPABASE_URL");
function resolveServiceKey(): string {
  const raw = env("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const named = parsed?.default ?? Object.values(parsed ?? {})[0];
      if (typeof named === "string" && named) return named;
    } catch { /* fall through */ }
  }
  return env("SUPABASE_SERVICE_ROLE_KEY");
}
const SERVICE_KEY = resolveServiceKey();
const RESEND_API_KEY = env("RESEND_API_KEY");
const NOTIFY_EMAILS = ["orders1@mystrollers.com"];
const EMAIL_FROM = "Baby Central <support@mystrollers.com>";
const APPT_CRON_SECRET = env("APPT_CRON_SECRET");
const PAGE_URL = env("APPT_PAGE_URL") || "https://gift.mystrollers.com/appointments.html";
const STAFF_PAGE_URL = env("APPT_STAFF_PAGE_URL") ||
  "https://gift.mystrollers.com/appointments-staff.html";
const ALLOWED_ORIGINS = (env("APPT_ALLOWED_ORIGINS") ||
  "https://gift.mystrollers.com,https://www.mystrollers.com,https://mystrollers.com,https://mystrollers.github.io")
  .split(",").map((s) => s.trim());

// ---------- types & hours (Mike / Calendly setup Dec 24 2026) ----------
// Layette: 1 hr 30 min for 1 gender, 3 hr for 2 genders (Mike Dec 24).
// Types are staff-editable (Mike Dec 28) in appointment_types; these
// defaults seed/fall back only if the table is empty (pre-SQL).
type ApptType = { id: string; label: string; minutes: number; blurb: string;
  seats: number; seatGroup: string; showToCustomers: boolean; sortOrder: number;
  noticeHours: number };
const DEFAULT_TYPES: ApptType[] = [
  { id: "layette-90", label: "Layette Clothing — 1 Hr 30 Min (1 gender)", minutes: 90,
    seats: 1, seatGroup: "layette", showToCustomers: true, sortOrder: 10, noticeHours: 4,
    blurb: "In-person layette appointment at Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223." },
  { id: "layette-180", label: "Layette Clothing — 3 Hr (2 genders)", minutes: 180,
    seats: 1, seatGroup: "layette", showToCustomers: true, sortOrder: 20, noticeHours: 4,
    blurb: "In-person layette appointment at Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223." },
  { id: "gear", label: "Gear Consult — 1 Hr", minutes: 60, seats: 2,
    seatGroup: "gear", showToCustomers: true, sortOrder: 30, noticeHours: 4,
    blurb: "Strollers, car seats and gear, in person at Baby Central." },
  { id: "registry", label: "Registry Consult — 1 Hr", minutes: 60, seats: 2,
    seatGroup: "registry", showToCustomers: true, sortOrder: 40, noticeHours: 4,
    blurb: "Build your baby registry with us in person at Baby Central." },
  { id: "furniture", label: "Furniture Consult — 1 Hr", minutes: 60, seats: 2,
    seatGroup: "furniture", showToCustomers: true, sortOrder: 50, noticeHours: 4,
    blurb: "Nursery furniture, in person at Baby Central." },
];
type SeatGroup = "layette" | "gear" | "registry" | "furniture";
type SeatSettings = Record<SeatGroup, number>;
const SEAT_DEFAULTS: SeatSettings = { layette: 1, gear: 2, registry: 2, furniture: 2 };
const validSeatSettings = (seats: any) =>
  (["layette", "gear", "registry", "furniture"] as SeatGroup[])
    .every((g) => Number.isInteger(seats?.[g]) && seats[g] >= 1 && seats[g] <= 10);
// Appointment hours, America/New_York. [open, close] in minutes from
// midnight; null = closed. Saturday closed (Shabbat). Jewish holidays:
// staff add a block (staff page) — same as Calendly manual blocks.
const HOURS: Record<number, [number, number] | null> = {
  0: [11 * 60 + 30, 17 * 60], // Sun 11:30 AM–5 PM
  1: [10 * 60, 18 * 60],      // Mon 10 AM–6 PM
  2: [10 * 60, 18 * 60],
  3: [10 * 60, 18 * 60],
  4: [10 * 60, 18 * 60],      // Thu
  5: [10 * 60, 14 * 60],      // Fri 10 AM–2 PM
  6: null,                    // Sat closed
};
const TZ = "America/New_York";
const SLOT_STEP_MIN = 30;
const BUFFER_DEFAULT_MIN = 0;   // Mike Dec 28: default no buffer
const NOTICE_DEFAULT_HOURS = 4;  // per-type, staff-editable (Mike Dec 30)
const validNoticeHours = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 168 &&
  Math.abs(v * 4 - Math.round(v * 4)) < 1e-9;  // quarter hours, 0-168
const MAX_AHEAD_DAYS = 60;
// Mincha defaults: block sunset-20min for 40 minutes, every day
// (Mike Dec 24). Staff-editable in appointment_settings; these are the
// seed/fallback values only.
const MINCHA_DEFAULT_BEFORE_MIN = 20;
const MINCHA_DEFAULT_MINUTES = 40;
const BROOKLYN_LAT = "40.59";   // 2436 McDonald Ave area, same as blackout
const BROOKLYN_LON = "-73.97";

// ---------- small helpers (gift-money patterns) ----------
const clean = (v: unknown, n = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const esc = (v: unknown) => clean(v, 300).replace(/&/g, "&amp;").replace(/</g, "&lt;");
async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const fetchTimeout = (input: any, init: any = {}, ms = 15000) =>
  fetch(input, { ...init, signal: init.signal ?? AbortSignal.timeout(ms) });
const dbFetch = (input: any, init: any = {}) => {
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  const auth = headers.get("authorization") ?? "";
  if (SERVICE_KEY.startsWith("sb_") && auth.includes(SERVICE_KEY)) headers.delete("authorization");
  if (SERVICE_KEY && !headers.get("apikey")) headers.set("apikey", SERVICE_KEY);
  return fetchTimeout(input, { ...init, headers }, 10000);
};
const db = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false }, global: { fetch: dbFetch },
});
const typeView = (t: ApptType) => ({ id: t.id, label: t.label,
  minutes: t.minutes, blurb: t.blurb, seats: t.seats,
  seatGroup: t.seatGroup, showToCustomers: t.showToCustomers,
  sortOrder: t.sortOrder, noticeHours: t.noticeHours });
const typeMap = (types: ApptType[]) =>
  new Map(types.map((t) => [t.id, t]));
// Name as booked first (snapshot), then current type name, then the
// seed default, then the raw id. Renaming a type never renames an
// existing booking's text/email/card.
const labelFor = (row: any, types?: ApptType[] | null) =>
  clean(row?.type_label, 80) ||
  (types ? typeMap(types).get(row?.type_id)?.label : undefined) ||
  DEFAULT_TYPES.find((t) => t.id === row?.type_id)?.label ||
  row?.type_id || "Appointment";
// Booked length from the row itself, so editing a type duration (or
// moving a booking after an edit) never stretches/shrinks it.
const bookedMinutes = (row: any, types?: ApptType[] | null) => {
  const mins = Math.round((new Date(row?.ends_at).getTime() -
    new Date(row?.starts_at).getTime()) / 60_000);
  if (Number.isFinite(mins) && mins > 0) return mins;
  return (types ? typeMap(types).get(row?.type_id)?.minutes : undefined) ??
    DEFAULT_TYPES.find((t) => t.id === row?.type_id)?.minutes ?? null;
};
let typesCache: { at: number; value: ApptType[] } | null = null;
// Editable types from appointment_types, cached briefly per isolate.
// Returns null on DB error (callers fail closed for booking/slots,
// same as Mincha settings). Empty table = pre-seed: use defaults
// with the legacy seat numbers so deploy order cannot break booking.
async function getTypes(force = false): Promise<ApptType[] | null> {
  if (!force && typesCache && Date.now() - typesCache.at < 10_000)
    return typesCache.value;
  const { data, error } = await db.from("appointment_types")
    .select("*")  // * so notice_hours is optional until its SQL runs
    .order("sort_order", { ascending: true })
    .order("label", { ascending: true }).limit(100);
  if (error) {
    // Table not created yet (SQL not run): defaults keep the calendar
    // working exactly as before; any other DB error fails closed.
    if (/appointment_types/.test(error.message ?? "") &&
        /does not exist|schema cache|Could not find/i.test(error.message ?? ""))
      return DEFAULT_TYPES.map((t) => ({ ...t }));
    console.error("appointments types", error.code ?? "");
    return null;
  }
  let value: ApptType[];
  if (!data?.length) {
    const settings = await getMinchaSettings();
    value = DEFAULT_TYPES.map((t) => ({ ...t,
      seats: settings?.seats[t.seatGroup as SeatGroup] ?? t.seats }));
  } else {
    value = data.map((r: any) => ({ id: r.id, label: r.label,
      minutes: r.minutes, blurb: r.blurb ?? "", seats: r.seats,
      seatGroup: r.seat_group, showToCustomers: r.show_to_customers !== false,
      sortOrder: r.sort_order ?? 100,
      noticeHours: validNoticeHours(Number(r.notice_hours))
        ? Number(r.notice_hours) : NOTICE_DEFAULT_HOURS }))
      .filter((t: ApptType) => t.id && t.label &&
        Number.isInteger(t.minutes) && t.minutes >= 15 && t.minutes <= 480 &&
        Number.isInteger(t.seats) && t.seats >= 1 && t.seats <= 10 &&
        !!t.seatGroup);
    if (!value.length) return null;
  }
  typesCache = { at: Date.now(), value };
  return value;
}
function cors(req: Request) {
  const origin = (req.headers.get("origin") ?? "").replace(/\/+$/, "");
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}
const json = (req: Request, body: any, status = 200) =>
  new Response(JSON.stringify(body), { status,
    headers: { ...cors(req), "Content-Type": "application/json" } });
const fail = (req: Request, error: string, status = 400) => json(req, { ok: false, error }, status);
function clientIp(req: Request): string {
  for (const h of ["cf-connecting-ip", "true-client-ip", "x-real-ip", "x-client-ip"]) {
    const v = req.headers.get(h); if (v) return v.trim();
  }
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}
async function audit(event: string, rateKey: string, detail: any = {}) {
  const { error } = await db.from("kiosk_audit")
    .insert({ event, rate_key: rateKey, detail });
  if (error) console.error("appointments audit", event, error.code ?? "");
}
async function rateLimited(key: string, maxPerHour: number): Promise<boolean> {
  const since = new Date(Date.now() - 3600_000).toISOString();
  const { count } = await db.from("kiosk_audit")
    .select("id", { count: "exact", head: true })
    .eq("rate_key", key).gte("created_at", since);
  return (count ?? 0) >= maxPerHour;
}

// ---------- New York time ----------
function nyOffsetMs(utcMs: number): number {
  // Offset of America/New_York at that instant (negative, e.g. -5h).
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(utcMs));
  const p: any = {};
  for (const x of parts) p[x.type] = Number(x.value);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - utcMs;
}
function nyWallToUtc(dateStr: string, minutes: number): number {
  const [y, m, d] = dateStr.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, Math.floor(minutes / 60), minutes % 60);
  return guess - nyOffsetMs(guess);
}
function nyDateStr(utcMs: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ,
    year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(utcMs));
  const p: any = {};
  for (const x of parts) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day}`;
}
const fmtWhen = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: TZ,
  weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
  .format(new Date(iso));
const fmtTime = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: TZ,
  hour: "numeric", minute: "2-digit" }).format(new Date(iso));

// ---------- Mincha block + staff blocked times ----------
// Mincha settings persist in appointment_settings (singleton id=1).
// Cached briefly per isolate; staff-list and saves force a refresh.
type MinchaSettings = { beforeMinutes: number; durationMinutes: number;
  seats: SeatSettings; bufferMinutes: number };
const validBufferMinutes = (v: unknown) =>
  Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 240;
let minchaSettingsCache: { at: number; value: MinchaSettings } | null = null;
const validMinchaSettings = (before: unknown, duration: unknown) =>
  Number.isInteger(before) && Number.isInteger(duration) &&
  (before as number) >= 0 && (before as number) <= 240 &&
  (duration as number) >= 0 && (duration as number) <= 240;
async function getMinchaSettings(force = false): Promise<MinchaSettings | null> {
  if (!force && minchaSettingsCache &&
      Date.now() - minchaSettingsCache.at < 10_000)
    return minchaSettingsCache.value;
  const { data, error } = await db.from("appointment_settings")
    .select("mincha_before_min,mincha_minutes,layette_seats,gear_seats,registry_seats,furniture_seats,buffer_minutes")
    .eq("id", 1).maybeSingle();
  if (error) {
    console.error("appointments mincha settings", error.code ?? "");
    return null; // fail closed until the SQL has run / DB is back
  }
  const value: MinchaSettings = data
    ? { beforeMinutes: data.mincha_before_min,
        durationMinutes: data.mincha_minutes,
        seats: { layette: data.layette_seats, gear: data.gear_seats,
          registry: data.registry_seats, furniture: data.furniture_seats },
        bufferMinutes: data.buffer_minutes ?? BUFFER_DEFAULT_MIN }
    : { beforeMinutes: MINCHA_DEFAULT_BEFORE_MIN,
        durationMinutes: MINCHA_DEFAULT_MINUTES, seats: { ...SEAT_DEFAULTS },
        bufferMinutes: BUFFER_DEFAULT_MIN };
  if (!validMinchaSettings(value.beforeMinutes, value.durationMinutes) ||
      !validSeatSettings(value.seats) ||
      !validBufferMinutes(value.bufferMinutes))
    return null;
  minchaSettingsCache = { at: Date.now(), value };
  return value;
}
// Sunset from Hebcal zmanim (Brooklyn store coordinates), cached per
// NY date in this isolate. Returns [startMs, endMs], or null when
// Hebcal/settings cannot be checked (callers fail closed).
const sunsetCache = new Map<string, number>();
async function sunsetMsFor(dateStr: string): Promise<number | null> {
  let sunsetMs = sunsetCache.get(dateStr);
  if (sunsetMs !== undefined) return sunsetMs;
  try {
    const r = await fetchTimeout(
      `https://www.hebcal.com/zmanim?cfg=json&latitude=${BROOKLYN_LAT}` +
      `&longitude=${BROOKLYN_LON}&tzid=America/New_York&date=${dateStr}`,
      {}, 8000);
    if (!r.ok) throw new Error(`hebcal zmanim ${r.status}`);
    const data = await r.json();
    const sunset = data?.times?.sunset ?? data?.sunset;
    sunsetMs = new Date(sunset ?? "").getTime();
    if (!Number.isFinite(sunsetMs) || nyDateStr(sunsetMs) !== dateStr)
      throw new Error("hebcal zmanim bad sunset");
    sunsetCache.set(dateStr, sunsetMs);
    return sunsetMs;
  } catch (e) {
    console.error("appointments mincha sunset check failed", dateStr,
      String(e).slice(0, 160));
    return null;
  }
}
async function minchaRange(dateStr: string,
    settings?: MinchaSettings | null): Promise<[number, number] | null> {
  const cfg = settings === undefined ? await getMinchaSettings() : settings;
  if (!cfg) return null;
  const sunsetMs = await sunsetMsFor(dateStr);
  if (sunsetMs === null) return null;
  const startMs = sunsetMs - cfg.beforeMinutes * 60_000;
  return [startMs, startMs + cfg.durationMinutes * 60_000];
}
const overlapsRange = (sMs: number, busyUntilMs: number,
  range: [number, number]) => sMs < range[1] && busyUntilMs > range[0];
const overlapsMincha = overlapsRange;
// Staff backend view (Mike Dec 24): each day's Mincha blocked time for
// the ONE compact staff box. One entry per NY date in [fromMs, toMs)
// whose block is still ahead; unknown:true when Hebcal/settings cannot
// be checked that day (booking fails closed then, staff should see why).
// Duration 0 = Mincha blocking off: no rows (settings still returned).
async function minchaBlocksForRange(fromMs: number, toMs: number,
    settings?: MinchaSettings | null) {
  const cfg = settings === undefined ? await getMinchaSettings(true) : settings;
  const dates: string[] = [];
  let d = nyDateStr(fromMs);
  for (let i = 0; i < 31 && nyWallToUtc(d, 0) < toMs; i++) {
    dates.push(d);
    const [y, m, day] = d.split("-").map(Number);
    d = new Date(Date.UTC(y, m - 1, day + 1)).toISOString().slice(0, 10);
  }
  if (cfg && cfg.durationMinutes === 0) return [];
  const ranges = await Promise.all(dates.map((date) => minchaRange(date, cfg)));
  const blocks: any[] = [];
  dates.forEach((date, i) => {
    const range = ranges[i];
    if (!range || !cfg) { blocks.push({ date, unknown: true }); return; }
    if (range[1] <= fromMs || range[0] >= toMs) return;
    const startsAt = new Date(range[0]).toISOString();
    const endsAt = new Date(range[1]).toISOString();
    blocks.push({ date, startsAt, endsAt,
      sunsetAt: new Date(range[0] + cfg.beforeMinutes * 60_000).toISOString(),
      sunset: fmtTime(new Date(range[0] + cfg.beforeMinutes * 60_000).toISOString()),
      when: `${fmtWhen(startsAt)}–${fmtTime(endsAt)}`,
      label: "Mincha — blocked (no appointments)" });
  });
  return blocks;
}
// Staff blocked times: one-time / every-day / every-week rules in
// appointment_block_rules (NY wall-clock minutes, so DST is handled by
// nyWallToUtc). Editable + deletable by staff; existing appointments
// are never moved by a rule.
const BLOCK_REPEATS = ["once", "daily", "weekly"];
const blockRuleView = (r: any) => ({ id: r.id, label: r.label,
  repeat: r.repeat, startDate: r.start_date, endDate: r.end_date ?? null,
  weekdays: r.weekdays ?? [], startMinutes: r.start_minutes,
  endMinutes: r.start_minutes + r.duration_minutes,
  durationMinutes: r.duration_minutes, active: r.active !== false });
async function listBlockRules() {
  const { data, error } = await db.from("appointment_block_rules")
    .select("*").eq("active", true)
    .order("start_date", { ascending: true })
    .order("start_minutes", { ascending: true }).limit(200);
  if (error) {
    console.error("appointments block rules", error.code ?? "");
    return null;
  }
  return data ?? [];
}
function blockRuleApplies(r: any, dateStr: string): boolean {
  if (r.active === false) return false;
  if (dateStr < r.start_date) return false;
  if (r.end_date && dateStr > r.end_date) return false;
  if (r.repeat === "once") return dateStr === r.start_date;
  if (r.repeat === "daily") return true;
  if (r.repeat === "weekly") {
    const [y, m, d] = dateStr.split("-").map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
    return Array.isArray(r.weekdays) && r.weekdays.includes(dow);
  }
  return false;
}
// Blocked ranges for one NY date, or null on DB error (fail closed).
async function customBlockRanges(dateStr: string):
    Promise<[number, number][] | null> {
  const rules = await listBlockRules();
  if (!rules) return null;
  return rules.filter((r: any) => blockRuleApplies(r, dateStr))
    .map((r: any) => {
      const startMs = nyWallToUtc(dateStr, r.start_minutes);
      return [startMs, startMs + r.duration_minutes * 60_000] as [number, number];
    });
}

// ---------- availability + seats ----------
type BusyRow = { startMs: number; endsMs: number; busyUntilMs: number; typeId: string;
  status: string; seatGroup: string | null };
async function busyRows(fromMs: number, toMs: number, excludeId?: string):
    Promise<BusyRow[] | null> {
  let q = db.from("appointments").select("id,type_id,status,starts_at,ends_at,busy_until")
    .in("status", ["booked", "blocked"])
    .lt("starts_at", new Date(toMs).toISOString())
    .gt("busy_until", new Date(fromMs).toISOString());
  if (excludeId) q = q.neq("id", excludeId);
  const { data, error } = await q;
  if (error) { console.error("appointments busy", error.code ?? ""); return null; }
  const types = await getTypes();
  if (!types) return null; // fail closed: seat groups unknown
  const byId = typeMap(types);
  return (data ?? []).map((r: any) => ({
    startMs: new Date(r.starts_at).getTime(),
    endsMs: new Date(r.ends_at).getTime(),
    // Busy = actual end + buffer snapshot taken at booking time.
    // Rows booked at buffer 0 have busy_until = ends_at (back-to-back).
    busyUntilMs: Math.max(new Date(r.ends_at).getTime(),
      new Date(r.busy_until).getTime() || 0),
    typeId: r.type_id, status: r.status,
    seatGroup: byId.get(r.type_id)?.seatGroup ??
      DEFAULT_TYPES.find((t) => t.id === r.type_id)?.seatGroup ?? null }));
}
// Highest number of same-service appointments busy at any one moment
// inside [sMs, busyUntilMs). Staggered overlaps do not stack unless
// they are actually simultaneous; touching at an endpoint is free.
function maxConcurrent(rows: BusyRow[], seatGroup: string,
    sMs: number, busyUntilMs: number, staffBackToBack = false): number {
  const events: [number, number][] = [];
  for (const r of rows) {
    if (r.status !== "booked" || r.seatGroup !== seatGroup) continue;
    const start = Math.max(r.startMs, sMs);
    const end = Math.min(r.busyUntilMs, busyUntilMs); // seat held through buffer
    if (start < end) events.push([start, 1], [end, -1]);
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]); // ends before starts
  let current = 0, max = 0;
  for (const [, delta] of events) {
    current += delta;
    if (current > max) max = current;
  }
  return max;
}
function seatAvailability(rows: BusyRow[], type: ApptType, sMs: number,
    busyUntilMs: number, staffBackToBack = false) {
  const group = type.seatGroup;
  const seatsTotal = type.seats;
  // Staff block rows are exclusive for every service.
  if (rows.some((r) => r.status === "blocked" &&
      sMs < r.busyUntilMs && busyUntilMs > r.startMs))
    return { ok: false, seatsLeft: 0, seatsTotal, blockedRow: true };
  const seatsLeft = seatsTotal - maxConcurrent(rows, group, sMs, busyUntilMs, staffBackToBack);
  return { ok: seatsLeft > 0, seatsLeft: Math.max(0, seatsLeft), seatsTotal,
    blockedRow: false };
}
async function slotsFor(dateStr: string, typeId: string, excludeId?: string,
    staffBackToBack = false,
    opts: { allowHidden?: boolean; durationMinutes?: number;
      override?: boolean } = {}) {
  const types = await getTypes();
  const type = types ? typeMap(types).get(typeId) : undefined;
  if (!type || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  // Hidden types: no new customer slots. Staff, and a customer moving
  // their own existing booking of that type, pass allowHidden.
  if (!type.showToCustomers && !opts.allowHidden)
    return { closed: false, slots: [] as any[] };
  const minutes = opts.durationMinutes ?? type.minutes;
  const [y, m, d] = dateStr.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
  const hours = HOURS[dow];
  if (!hours) return { closed: true, slots: [] as any[] };
  const dayStart = nyWallToUtc(dateStr, 0), dayEnd = dayStart + 36 * 3600_000;
  const [busy, settings, custom] = await Promise.all([
    busyRows(dayStart, dayEnd, excludeId), getMinchaSettings(),
    customBlockRanges(dateStr)]);
  const mincha = settings ? await minchaRange(dateStr, settings) : null;
  // Fail closed: no slots if the calendar, seats/Mincha settings or
  // sunset, or staff blocked times cannot be verified.
  if (!busy || !settings || !mincha || !custom)
    return { closed: false, slots: [] as any[], dbError: true };
  const blocked: [number, number][] = [mincha, ...custom];
  const now = Date.now();
  const slots: any[] = [];
  // Candidate starts: the 30-min grid, plus the exact moment an
  // existing booking's buffer ends (ends 1:00 + 15 buffer -> a
  // 1:15 PM start is offered, not only the next grid time 1:30).
  const starts = new Set<number>();
  // Override also offers starts that end after closing (Mike Dec 30).
  for (let start = hours[0];
      opts.override ? start < hours[1] : start + minutes <= hours[1];
      start += SLOT_STEP_MIN)
    starts.add(start);
  for (const r of busy) {
    if (r.status !== "booked" || r.busyUntilMs <= r.endsMs) continue;
    const start = Math.round((r.busyUntilMs - nyWallToUtc(dateStr, 0)) / 60_000);
    if (start >= hours[0] &&
        (opts.override ? start < hours[1] : start + minutes <= hours[1]))
      starts.add(start);
  }
  for (const start of [...starts].sort((a, b) => a - b)) {
    const sMs = nyWallToUtc(dateStr, start);
    // Busy range = appointment + current buffer (default 0:
    // back-to-back for everyone, Mike Dec 28 — Dec 30 Layette ends
    // 1:00 PM, next 3 hr starts 1:00 PM, customer page too).
    const busyUntil = sMs + (minutes + settings.bufferMinutes) * 60_000;
    const reasons: string[] = [];
    let level = "";
    if (sMs <= now) continue;  // never offer a past start, even override
    if (sMs < now + type.noticeHours * 3600_000) {
      reasons.push(`Less than ${type.noticeHours} hours from now`); level = "warn";
    }
    if (sMs > now + MAX_AHEAD_DAYS * 86400_000) continue;
    if (overlapsMincha(sMs, busyUntil, mincha)) {
      reasons.push("During Mincha"); level = "bad";
    }
    if (custom.some((range) => overlapsRange(sMs, busyUntil, range))) {
      reasons.push("Blocked time"); level = "bad";
    }
    if (start + minutes > hours[1]) {
      reasons.push("Ends after closing"); if (!level) level = "warn";
    }
    const seat = seatAvailability(busy, type, sMs, busyUntil, staffBackToBack);
    if (!seat.ok) {
      reasons.push(seat.blockedRow ? "Blocked time" : "All seats full");
      level = "bad";
    }
    if (reasons.length && !opts.override) continue;
    slots.push({ startsAt: new Date(sMs).toISOString(),
      seatsLeft: seat.seatsLeft, seatsTotal: seat.seatsTotal,
      warning: reasons.length ? [...new Set(reasons)].join(" · ") : null,
      warningLevel: reasons.length ? level : null });
  }
  return { closed: false, slots };
}
async function slotIsFree(typeId: string, startsAtIso: string, excludeId?: string,
    opts: { allowHidden?: boolean; durationMinutes?: number;
      override?: boolean } = {}) {
  const sMs = new Date(startsAtIso).getTime();
  if (isNaN(sMs)) return false;
  const res = await slotsFor(nyDateStr(sMs), typeId, excludeId, false, opts);
  return !!res && res.slots.some((s: any) =>
    s.startsAt === new Date(sMs).toISOString());
}

// ---------- staff auth (same login as gift staff page) ----------
async function staffAuth(b: any) {
  const t = clean(b.staffToken, 80);
  if (!t) return null;
  const { data } = await db.from("gift_staff_sessions").select("*")
    .eq("token_hash", await sha256(t)).maybeSingle();
  if (!data) return null;
  if (new Date(data.expires_at).getTime() < Date.now()) {
    await db.from("gift_staff_sessions").delete().eq("id", data.id);
    return null;
  }
  return { name: data.display_name, username: data.username, role: data.role };
}

// ---------- email to staff + text queue for customer ----------
const manageUrl = (row: any) => row?.manage_token
  ? `${PAGE_URL}?v=20261224booked2&t=${encodeURIComponent(row.manage_token)}` : null;
function customerText(row: any, kind: "booked" | "cancelled" | "rescheduled" | "changed",
    types?: ApptType[] | null): string {
  const when = `${fmtWhen(row.starts_at)}–${fmtTime(row.ends_at)}`;
  const what = labelFor(row, types);
  if (kind === "cancelled")
    return `Hi ${row.name}, this is Baby Central. Your appointment (${what}) on ${when} was cancelled. ` +
      `Questions? Call/text 718-372-2229.`;
  const head = kind === "rescheduled" ? "your appointment was moved to"
    : kind === "changed" ? "your appointment was changed to" : "you are booked for";
  const link = manageUrl(row);
  return `Hi ${row.name}, this is Baby Central — ${head} ${what} on ${when} at 2436 McDonald Ave, Brooklyn. ` +
    (link ? `Need to change or cancel? ${link} ` : `Need to change it? Call/text 718-372-2229. `) +
    `We can't wait to help you get ready for baby!`;
}
function addDaysStr(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
// Due the day before (NY date), and still due on the day itself if staff
// missed it. Not due once sent, once the customer confirmed, or past.
// Gift staff Needs action box (Mike Dec 24; widened Dec 28): same
// day-before window as the Appointments staff reminder queue —
// booked, reminder still pending, customer not confirmed, starts
// in the future, NY date is today or tomorrow. (Exact-24h hid
// tomorrow-morning appointments until mid-morning the day before.)
// No-phone bookings are included (flagged in the box) so they are
// not lost. Query bound only; needsActionDue does the exact check.
const NEEDS_ACTION_QUERY_MS = 48 * 3600_000;
function needsActionDue(row: any, nowMs = Date.now()): boolean {
  if (row.status !== "booked" || row.confirmed_at) return false;
  if ((row.reminder_status ?? "pending") !== "pending") return false;
  const startMs = new Date(row.starts_at).getTime();
  return !isNaN(startMs) && startMs > nowMs &&
    nyDateStr(startMs) <= addDaysStr(nyDateStr(nowMs), 1);
}
function reminderDue(row: any): boolean {
  if (row.status !== "booked" || !row.phone || row.confirmed_at) return false;
  if ((row.reminder_status ?? "pending") !== "pending") return false;
  const startMs = new Date(row.starts_at).getTime();
  if (isNaN(startMs) || startMs <= Date.now()) return false;
  return nyDateStr(startMs) <= addDaysStr(nyDateStr(Date.now()), 1);
}
function reminderText(row: any, types?: ApptType[] | null): string {
  const when = `${fmtWhen(row.starts_at)}–${fmtTime(row.ends_at)}`;
  const what = labelFor(row, types);
  const day = nyDateStr(new Date(row.starts_at).getTime()) === nyDateStr(Date.now())
    ? "today" : "tomorrow";
  const link = manageUrl(row);
  return `Hi ${row.name}, this is Baby Central — reminder: your appointment (${what}) is ${day}, ${when}, ` +
    `at 2436 McDonald Ave, Brooklyn. ` +
    (link ? `Please tap to confirm: ${link} Need to change or cancel? Same link.`
          : `Please reply to confirm. Need to change it? Call/text 718-372-2229.`);
}
async function emailStaff(row: any, headline: string,
    types?: ApptType[] | null): Promise<boolean> {
  if (!RESEND_API_KEY || !NOTIFY_EMAILS.length) return false;
  const what = labelFor(row, types ?? await getTypes());
  const rows: [string, string][] = [
    ["Appointment", row.public_code],
    ["Type", what],
    ["When", `${fmtWhen(row.starts_at)}–${fmtTime(row.ends_at)}`],
    ["Customer", row.name], ["Phone", row.phone],
    ["Note", row.note || "—"], ["Booked by", row.source],
    ["Customer confirmed", row.confirmed_at ? `YES — ${fmtWhen(row.confirmed_at)}` : "Not yet"],
    ["Customer text", headline.includes("confirmed") ? "—" : "Waiting — send from staff page"],
  ];
  try {
    const r = await fetchTimeout("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: EMAIL_FROM, to: NOTIFY_EMAILS, reply_to: "support@mystrollers.com",
        subject: `${headline}: ${what} — ${fmtWhen(row.starts_at)} — ${clean(row.name, 60)}`,
        html: `<h2>${esc(headline)}</h2><table>` +
          rows.map(([k, v]) => `<tr><td><b>${esc(k)}</b></td><td>${esc(v)}</td></tr>`).join("") +
          `</table><p>Staff page: ${STAFF_PAGE_URL}</p>`,
        text: `${headline}\n` + rows.map(([k, v]) => `${k}: ${v}`).join("\n") +
          `\nStaff page: ${STAFF_PAGE_URL}`,
      }),
    });
    if (!r.ok) throw new Error(`resend ${r.status}`);
    await audit("appt-staff-email", `appt-email:${headline}:${row.public_code}:${row.starts_at}`, {});
    return true;
  } catch (e) {
    console.error("appointments staff email failed", row.public_code, String(e).slice(0, 200));
    return false;
  }
}

// ---------- booking core ----------
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function publicCode(): string {
  const raw = crypto.getRandomValues(new Uint8Array(6));
  return "AP-" + [...raw].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join("");
}
function newToken(): string {
  const raw = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const validPhone = (p: string) => p.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "").length === 10;
const normPhone = (p: string) => p.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");

async function createBooking(req: Request, b: any, source: "online" | "staff",
    staffName = "") {
  const typeId = clean(b.typeId, 40);
  const types = await getTypes();
  const type = types ? typeMap(types).get(typeId) : undefined;
  const name = clean(b.name, 80);
  const phone = normPhone(clean(b.phone, 30));
  const note = clean(b.note, 300);
  const startsAt = clean(b.startsAt, 40);
  if (!types) return fail(req, "Could not check the calendar. Please try again or call/text 718-372-2229.", 500);
  if (!type) return fail(req, "Pick an appointment type.");
  if (source === "online" && !type.showToCustomers)
    return fail(req, "That appointment is not available online. Please call/text 718-372-2229.");
  if (!name) return fail(req, "Enter your name.");
  if (!validPhone(phone)) return fail(req, "Enter a 10-digit cell number.");
  if (source === "online" && !(await slotIsFree(typeId, startsAt)))
    return fail(req, "That time was just taken. Pick another time.", 409);
  const sMs = new Date(startsAt).getTime();
  if (isNaN(sMs)) return fail(req, "Pick a time.");
  // Mincha block applies to staff-add too (online already passed the
  // slot check, which includes Mincha; this is the direct guard).
  // Busy range includes the current buffer (default 0).
  const settings = await getMinchaSettings();
  if (!settings)
    return fail(req, "Could not check the calendar. Please try again or call/text 718-372-2229.", 500);
  const busyUntilMs = sMs + (type.minutes + settings.bufferMinutes) * 60_000;
  const [busy, custom] = await Promise.all([
    busyRows(sMs, busyUntilMs), customBlockRanges(nyDateStr(sMs))]);
  const mincha = await minchaRange(nyDateStr(sMs), settings);
  if (!busy || !mincha || !custom)
    return fail(req, "Could not check the calendar. Please try again or call/text 718-372-2229.", 500);
  // Staff override (Mike Dec 30: all) skips Mincha/blocked/seats.
  // Online can never set it: source is server-chosen, staff-add is
  // staffAuth-gated before it gets here.
  const override = source === "staff" && b.override === true;
  if (!override && overlapsMincha(sMs, busyUntilMs, mincha))
    return fail(req, "That time is during Mincha. Pick another time.", 409);
  if (!override && custom.some((range) => overlapsRange(sMs, busyUntilMs, range)))
    return fail(req, "That time is blocked. Pick another time.", 409);
  if (!override && !seatAvailability(busy, type, sMs, busyUntilMs,
      source === "staff").ok)
    return fail(req, "All seats for that time were just taken. Pick another time.", 409);
  const token = newToken();
  const row = {
    public_code: publicCode(), type_id: typeId, type_label: type.label,
    status: "booked",
    starts_at: new Date(sMs).toISOString(),
    ends_at: new Date(sMs + type.minutes * 60_000).toISOString(),
    busy_until: new Date(busyUntilMs).toISOString(), // ends + buffer snapshot
    name, phone, note: note || null, source,
    manage_token: token,
    manage_token_hash: await sha256(token),
    text_status: "manual_pending", reminder_status: "pending",
    ...(override ? { staff_override: true } : {}),
  };
  let { data, error } = await db.from("appointments").insert(row).select("*").single();
  if (error && override && /staff_override/.test(error.message ?? "")) {
    // SQL not run yet: retry without the flag (seat trigger may
    // still stop a full-seat override until the SQL runs).
    const { staff_override: _drop, ...rest } = row as any;
    ({ data, error } = await db.from("appointments").insert(rest).select("*").single());
  }
  if (error) {
    // Seat trigger = somebody won the last seat a second earlier.
    if (String(error.code) === "23P01" || /seats full|exclusion|overlap/i.test(error.message ?? ""))
      return fail(req, "All seats for that time were just taken. Pick another time.", 409);
    console.error("appointments book", error.code ?? "", String(error.message ?? "").slice(0, 200));
    return fail(req, "Something went wrong. Please call/text 718-372-2229.", 500);
  }
  await audit("appt-booked", `appt-book:${clientIp(req)}`,
    { code: data.public_code, typeId, source,
      ...(override ? { override: true, by: staffName } : {}) });
  const emailed = await emailStaff(data, "New appointment booked");
  return json(req, { ok: true, code: data.public_code, typeId,
    label: type.label, startsAt: data.starts_at, endsAt: data.ends_at,
    when: `${fmtWhen(data.starts_at)}–${fmtTime(data.ends_at)}`,
    manageToken: token, manageUrl: manageUrl(data), staffEmailed: emailed,
    override,
    text: customerText(data, "booked", types) });
}

async function rowByToken(token: string) {
  const t = clean(token, 80);
  if (!t) return null;
  const { data } = await db.from("appointments").select("*")
    .eq("manage_token_hash", await sha256(t)).maybeSingle();
  return data ?? null;
}
const publicView = (r: any, types?: ApptType[] | null) =>
  ({ code: r.public_code, typeId: r.type_id,
  label: labelFor(r, types),
  minutes: bookedMinutes(r, types), status: r.status,
  startsAt: r.starts_at, endsAt: r.ends_at, name: r.name,
  confirmed: !!r.confirmed_at, confirmedAt: r.confirmed_at ?? null,
  when: `${fmtWhen(r.starts_at)}–${fmtTime(r.ends_at)}` });
const staffView = (r: any, types?: ApptType[] | null) =>
  ({ ...publicView(r, types), id: r.id, phone: r.phone,
  note: r.note, source: r.source, textStatus: r.text_status,
  reminderStatus: r.reminder_status ?? "pending",
  reminderSentAt: r.reminder_sent_at ?? null,
  reminderDue: reminderDue(r),
  needsActionDue: needsActionDue(r),
  reminderText: r.status === "booked" ? reminderText(r, types) : null,
  manageUrl: r.status === "booked" ? manageUrl(r) : null,
  text: r.status === "booked" ? customerText(r, "booked", types) : null,
  createdAt: r.created_at });
// Rows booked before the staff change-link box only stored a token hash,
// so staff could not copy the link. On staff-list, mint + store a fresh
// token for any booked row missing one (rotates the old unseen token).
async function ensureManageLinks(rows: any[]) {
  for (const r of rows) {
    if (r.status !== "booked" || r.manage_token) continue;
    const token = newToken();
    const { error } = await db.from("appointments")
      .update({ manage_token: token, manage_token_hash: await sha256(token) })
      .eq("id", r.id).eq("status", "booked");
    if (!error) r.manage_token = token;
    else console.error("appointments manage link", error.code ?? "");
  }
  return rows;
}

async function cancelRow(req: Request, row: any, by: string) {
  if (row.status !== "booked" && row.status !== "blocked")
    return fail(req, "Already cancelled.");
  const { data, error } = await db.from("appointments")
    .update({ status: "cancelled", cancelled_at: new Date().toISOString(),
      cancelled_by: by, reminder_status: "none",
      text_status: row.status === "booked" ? "manual_pending" : row.text_status })
    .eq("id", row.id).in("status", ["booked", "blocked"]).select("*").single();
  if (error || !data) return fail(req, "Already cancelled.", 409);
  await audit("appt-cancelled", `appt-cancel:${clientIp(req)}`,
    { code: data.public_code, by });
  const types = await getTypes();
  if (data.type_id !== "block") await emailStaff(data, "Appointment cancelled", types);
  return json(req, { ok: true, ...publicView(data, types),
    text: data.type_id !== "block" ? customerText(data, "cancelled", types) : null });
}
async function rescheduleRow(req: Request, row: any, startsAt: string, by: string,
    override = false) {
  const types = await getTypes();
  const type = types ? typeMap(types).get(row.type_id) : undefined;
  if (!type || row.status !== "booked") return fail(req, "This appointment cannot be moved.");
  // Keep the booked length + allow its own type even if now hidden.
  const minutes = bookedMinutes(row, types) ?? type.minutes;
  if (!(await slotIsFree(row.type_id, startsAt, row.id,
      { allowHidden: true, durationMinutes: minutes, override })))
    return fail(req, "That time was just taken. Pick another time.", 409);
  const sMs = new Date(startsAt).getTime();
  const settings = await getMinchaSettings();
  if (!settings)
    return fail(req, "Could not check the calendar. Please try again or call/text 718-372-2229.", 500);
  const movePatch: any = { starts_at: new Date(sMs).toISOString(),
      ends_at: new Date(sMs + minutes * 60_000).toISOString(),
      // A move is a future booking: current buffer applies.
      busy_until: new Date(sMs +
        (minutes + settings.bufferMinutes) * 60_000).toISOString(),
      text_status: "manual_pending",
      confirmed_at: null, reminder_status: "pending", reminder_sent_at: null,
      staff_reminder_email_sent_at: null };
  if (override) movePatch.staff_override = true;
  let { data, error } = await db.from("appointments").update(movePatch)
    .eq("id", row.id).eq("status", "booked").select("*").single();
  if (error && override && /staff_override/.test(error.message ?? "")) {
    delete movePatch.staff_override;
    ({ data, error } = await db.from("appointments").update(movePatch)
      .eq("id", row.id).eq("status", "booked").select("*").single());
  }
  if (error || !data) {
    if (String(error?.code) === "23P01")
      return fail(req, "That time was just taken. Pick another time.", 409);
    return fail(req, "Something went wrong. Please call/text 718-372-2229.", 500);
  }
  await audit("appt-rescheduled", `appt-resched:${clientIp(req)}`,
    { code: data.public_code, by, from: row.starts_at, to: data.starts_at,
      ...(override ? { override: true } : {}) });
  await emailStaff(data, "Appointment moved", types);
  await ensureManageLinks([data]);
  return json(req, { ok: true, ...publicView(data, types), manageUrl: manageUrl(data),
    text: customerText(data, "rescheduled", types) });
}

// Change appointment type/length keeping the same start (Mike Dec 24:
// e.g. Layette 1.5 hr -> 3 hr). Conflict-checked BEFORE writing: the new
// busy range (new length + current buffer) must not overlap any other booked or
// blocked row, and must still fit inside opening hours. On conflict
// nothing is updated. Resets confirm/reminder/text like a move, because
// the customer must re-confirm the new length/end time.
async function changeTypeRow(req: Request, row: any, newTypeId: string, by: string) {
  const types = await getTypes();
  const byId = types ? typeMap(types) : new Map();
  const type = byId.get(newTypeId);
  if (!type) return fail(req, "Pick an appointment type.");
  if (row.status !== "booked" || !byId.get(row.type_id))
    return fail(req, "This appointment cannot be changed.");
  if (newTypeId === row.type_id)
    return json(req, { ok: true, unchanged: true, ...publicView(row, types),
      manageUrl: manageUrl(row) });
  // Customers can only change INTO a showing type; staff can use any.
  if (by === "customer" && !type.showToCustomers)
    return fail(req, "That appointment is not available online. Please call/text 718-372-2229.");
  const sMs = new Date(row.starts_at).getTime();
  if (isNaN(sMs)) return fail(req, "This appointment cannot be changed.");
  if (sMs <= Date.now())
    return fail(req, "This appointment already started. Please call/text 718-372-2229.");
  // Must still fit inside opening hours on that NY day.
  const dateStr = nyDateStr(sMs);
  const [y, m, d] = dateStr.split("-").map(Number);
  const hours = HOURS[new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay()];
  const startMin = Math.round((sMs - nyWallToUtc(dateStr, 0)) / 60_000);
  if (!hours || startMin < hours[0] || startMin + type.minutes > hours[1])
    return fail(req, "That length does not fit that day. Move the appointment first, then change the length.", 409);
  const endsMs = sMs + type.minutes * 60_000;
  const settings = await getMinchaSettings();
  if (!settings) return fail(req, "Could not check the calendar. Please try again or call/text 718-372-2229.", 500);
  const busyUntilMs = endsMs + settings.bufferMinutes * 60_000;
  const [busy, custom] = await Promise.all([
    busyRows(sMs, busyUntilMs, row.id), customBlockRanges(dateStr)]);
  const mincha = await minchaRange(dateStr, settings);
  if (!busy || !mincha || !custom) return fail(req, "Could not check the calendar. Please try again or call/text 718-372-2229.", 500);
  if (overlapsMincha(sMs, busyUntilMs, mincha))
    return fail(req, "That length runs into the Mincha blocked time, so nothing was changed. Move this appointment first to a time with enough room, then change the length.", 409);
  if (custom.some((range) => overlapsRange(sMs, busyUntilMs, range)))
    return fail(req, "That length runs into a blocked time, so nothing was changed. Move this appointment first to a time with enough room, then change the length.", 409);
  if (!seatAvailability(busy, type, sMs, busyUntilMs).ok)
    return fail(req, "That change overlaps another appointment and all seats for that service are taken, so nothing was changed. Move this appointment first to a time with a free seat, then change the length.", 409);
  const { data, error } = await db.from("appointments")
    .update({ type_id: newTypeId, type_label: type.label,
      ends_at: new Date(endsMs).toISOString(),
      busy_until: new Date(busyUntilMs).toISOString(),
      text_status: "manual_pending",
      confirmed_at: null, reminder_status: "pending", reminder_sent_at: null,
      staff_reminder_email_sent_at: null })
    .eq("id", row.id).eq("status", "booked").eq("type_id", row.type_id)
    .select("*").single();
  if (error || !data) {
    if (String(error?.code) === "23P01")
      return fail(req, "That change overlaps another appointment and all seats for that service are taken, so nothing was changed. Move this appointment first to a time with a free seat, then change the length.", 409);
    return fail(req, "Something went wrong. Please call/text 718-372-2229.", 500);
  }
  await audit("appt-type-changed", `appt-type:${clientIp(req)}`,
    { code: data.public_code, by, from: row.type_id, to: newTypeId });
  await emailStaff(data, "Appointment type / length changed", types);
  await ensureManageLinks([data]);
  return json(req, { ok: true, ...publicView(data, types), manageUrl: manageUrl(data),
    text: customerText(data, "changed", types) });
}

async function confirmRow(req: Request, row: any) {
  if (row.status !== "booked") return fail(req, "This appointment is not booked.");
  if (row.confirmed_at) return json(req, { ok: true, ...publicView(row, await getTypes()) });
  const { data, error } = await db.from("appointments")
    .update({ confirmed_at: new Date().toISOString() })
    .eq("id", row.id).eq("status", "booked").is("confirmed_at", null)
    .select("*").single();
  if (error || !data) {
    // Lost a race with a second tap: re-read, already confirmed is fine.
    const again = await rowByToken(row.manage_token ?? "");
    if (again?.confirmed_at) return json(req, { ok: true, ...publicView(again, await getTypes()) });
    return fail(req, "Could not confirm. Please call/text 718-372-2229.", 500);
  }
  await audit("appt-confirmed", `appt-confirm:${clientIp(req)}`, { code: data.public_code });
  const types = await getTypes();
  await emailStaff(data, "Appointment confirmed by customer", types);
  return json(req, { ok: true, ...publicView(data, types) });
}


// ---------- staff reminder email, 24h before (Mike Dec 24) ----------
// pg_cron every 15 min (sql/appointments-reminder-email-cron.sql) with
// header x-appt-cron-secret. Due = booked, starts within 24 hours (still
// ahead), reminder text not sent yet, customer not confirmed, staff not
// emailed yet for this appointment. One digest email per run; rows are
// claimed first (staff_reminder_email_sent_at) so overlapping runs can
// never double-email, and the claim is rolled back if the email fails.
// Blackout: same hebcal candle/havdalah pairing as gift-money daily
// summary; fail closed (skip, next run retries after havdalah).
function timingSafeEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function apptBlackout(now: Date): Promise<boolean> {
  const day = 86400_000;
  const urls = [
    "https://www.hebcal.com/shabbat?cfg=json&latitude=40.59&longitude=-73.97&tzid=America/New_York",
    `https://www.hebcal.com/hebcal?cfg=json&v=1&i=off&maj=on&c=on&latitude=40.59&longitude=-73.97&tzid=America/New_York&start=${nyDateStr(now.getTime() - 3 * day)}&end=${nyDateStr(now.getTime() + 3 * day)}`,
  ];
  const candles: number[] = [], havdalahs: number[] = [];
  for (const u of urls) {
    const r = await fetchTimeout(u, {}, 10000);
    if (!r.ok) throw new Error(`hebcal ${r.status}`);
    const data = await r.json();
    for (const item of data?.items ?? []) {
      const t = new Date(item?.date ?? "").getTime();
      if (!Number.isFinite(t)) continue;
      if (item.category === "candles") candles.push(t);
      if (item.category === "havdalah") havdalahs.push(t);
    }
  }
  if (!candles.length || !havdalahs.length)
    throw new Error("hebcal no candle/havdalah items");
  return candles.some((c) => c <= now.getTime() &&
    havdalahs.some((h) => h > c && h - c < 4 * day && now.getTime() < h));
}
async function reminderEmailCheck(req: Request, b: any) {
  const given = req.headers.get("x-appt-cron-secret") ?? "";
  if (!APPT_CRON_SECRET || !timingSafeEq(given, APPT_CRON_SECRET))
    return fail(req, "Not allowed.", 403);
  const now = new Date();
  const dryRun = b?.dryRun === true;
  if (!dryRun) {
    let blackout = true; // fail closed if hebcal cannot be checked
    try { blackout = await apptBlackout(now); }
    catch (e) { console.error("appointments reminder-email blackout check failed", String(e).slice(0, 160)); }
    if (blackout) return json(req, { ok: true, skipped: "Shabbat/holiday blackout", emailed: 0 });
  }
  const until = new Date(now.getTime() + 24 * 3600_000).toISOString();
  const { data, error } = await db.from("appointments").select("*")
    .eq("status", "booked").eq("reminder_status", "pending")
    .is("confirmed_at", null).is("staff_reminder_email_sent_at", null)
    .gt("starts_at", now.toISOString()).lte("starts_at", until)
    .order("starts_at", { ascending: true }).limit(100);
  if (error) {
    console.error("appointments reminder-email query", error.code ?? "");
    return fail(req, "Could not load appointments.", 500);
  }
  const due = data ?? [];
  if (dryRun) return json(req, { ok: true, dryRun: true, due: due.length,
    appointments: due.map((r: any) => ({ code: r.public_code, name: r.name,
      when: `${fmtWhen(r.starts_at)}–${fmtTime(r.ends_at)}`, hasPhone: !!r.phone })) });
  if (!due.length) return json(req, { ok: true, emailed: 0 });
  if (!RESEND_API_KEY || !NOTIFY_EMAILS.length)
    return json(req, { ok: true, emailed: 0, skipped: "staff email not configured" });
  // Claim first so a second overlapping run cannot email the same rows.
  const claimAt = new Date().toISOString();
  const { data: claimed, error: claimErr } = await db.from("appointments")
    .update({ staff_reminder_email_sent_at: claimAt })
    .in("id", due.map((r: any) => r.id))
    .is("staff_reminder_email_sent_at", null)
    .eq("status", "booked").eq("reminder_status", "pending")
    .select("*").order("starts_at", { ascending: true });
  if (claimErr || !claimed?.length) {
    if (claimErr) console.error("appointments reminder-email claim", claimErr.code ?? "");
    return json(req, { ok: true, emailed: 0 });
  }
  await ensureManageLinks(claimed);
  const types = await getTypes();
  const lines = claimed.map((r: any) =>
    `${r.name} — ${labelFor(r, types)} — ${fmtWhen(r.starts_at)}–${fmtTime(r.ends_at)}` +
    (r.phone ? ` — ${r.phone}` : " — NO PHONE ON FILE, add it on the staff page") +
    `\nText to send:\n${reminderText(r, types)}`);
  let sent = false;
  try {
    const r = await fetchTimeout("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: EMAIL_FROM, to: NOTIFY_EMAILS, reply_to: "support@mystrollers.com",
        subject: `⏰ Text reminder due: ${claimed.length} appointment${claimed.length === 1 ? "" : "s"} in the next 24 hours`,
        html: `<h2>⏰ Please text these customers their appointment reminder</h2>` +
          claimed.map((row: any) =>
            `<p><b>${esc(row.name)}</b> — ${esc(labelFor(row, types))} — ` +
            `${esc(fmtWhen(row.starts_at))}–${esc(fmtTime(row.ends_at))}` +
            (row.phone ? ` — ${esc(row.phone)}` : ` — <b>NO PHONE ON FILE</b>, add it on the staff page`) +
            `<br>Text to send:<br>${esc(reminderText(row, types))}</p>`).join("") +
          `<p>Send from the staff page (Text reminder / Copy reminder text), then Mark reminder sent:<br>${STAFF_PAGE_URL}</p>`,
        text: `Please text these customers their appointment reminder:\n\n` +
          lines.join("\n\n") +
          `\n\nSend from the staff page, then Mark reminder sent: ${STAFF_PAGE_URL}`,
      }),
    });
    if (!r.ok) throw new Error(`resend ${r.status}`);
    sent = true;
  } catch (e) {
    console.error("appointments reminder-email failed", String(e).slice(0, 200));
  }
  if (!sent) {
    // Roll the claim back so the next cron run retries.
    await db.from("appointments").update({ staff_reminder_email_sent_at: null })
      .in("id", claimed.map((r: any) => r.id))
      .eq("staff_reminder_email_sent_at", claimAt);
    return json(req, { ok: true, emailed: 0, skipped: "email failed, will retry" }, 502);
  }
  await audit("appt-reminder-email", `appt-reminder-email:${claimAt}`,
    { count: claimed.length, codes: claimed.map((r: any) => r.public_code) });
  return json(req, { ok: true, emailed: claimed.length });
}

// Delete-type safeguards (Mike Dec 30): counts for the confirm sheet
// and the delete itself. Upcoming = booked and not yet ended
// (in-progress counts too). Past = booked and already ended.
async function typeDeleteCounts(id: string) {
  const nowIso = new Date().toISOString();
  const base = () => db.from("appointments")
    .select("id", { count: "exact", head: true }).eq("type_id", id);
  const [up, past, canc] = await Promise.all([
    base().eq("status", "booked").gt("ends_at", nowIso),
    base().eq("status", "booked").lte("ends_at", nowIso),
    base().eq("status", "cancelled"),
  ]);
  if (up.error || past.error || canc.error) return null;
  return { upcoming: up.count ?? 0, past: past.count ?? 0,
    cancelled: canc.count ?? 0 };
}

// ---------- dispatch ----------
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
  if (req.method !== "POST") return fail(req, "POST only", 405);
  let b: any = {};
  try { b = await req.json(); } catch { return fail(req, "Bad request."); }
  const action = clean(b.action, 40);
  const ip = clientIp(req);
  try {
    switch (action) {
      case "health":
        return json(req, { ok: true, appointmentsConfigured: true,
          staffEmailConfigured: !!RESEND_API_KEY, notifyCount: NOTIFY_EMAILS.length,
          customerEmail: false, customerText: "manual_pending", slotsFix: "20261224grants",
          changeLinkConfigured: true, reminderConfigured: true,
          needsActionReminderConfigured: true,
          customerConfirmConfigured: true, changeTypeConfigured: true,
          minchaBlockConfigured: true, minchaStaffViewConfigured: true,
          minchaSettingsConfigured: true, blockedTimesConfigured: true,
          seatsConfigured: true, seatSettingsConfigured: true,
          staffBackToBackConfigured: true, bufferControlConfigured: true,
          appointmentTypesConfigured: true, staffOverrideConfigured: true,
          noticeHoursConfigured: true, deleteTypeConfigured: true,
          staffReminderEmailConfigured: !!APPT_CRON_SECRET && !!RESEND_API_KEY });
      case "config": {
        // Customers see showing types only. Staff (valid staffToken)
        // see every type, hidden included, for add/change/types box.
        const staff = b.staffToken ? await staffAuth(b) : null;
        const [settings, types] = await Promise.all([
          getMinchaSettings(), getTypes(!!staff)]);
        if (!types)
          return fail(req, "Times could not load. Please try again or call/text 718-372-2229.", 500);
        const seats = settings?.seats ?? SEAT_DEFAULTS;
        return json(req, { ok: true,
          types: types.filter((t) => staff || t.showToCustomers).map(typeView),
          seatSettings: seats, seatsConfigured: !!settings,
          bufferMinutes: settings?.bufferMinutes ?? BUFFER_DEFAULT_MIN,
          maxAheadDays: MAX_AHEAD_DAYS });
      }
      case "availability": {
        // Customer move/change slots must not block on their OWN row:
        // excludeToken resolves server-side to that appointment only.
        let excludeId = clean(b.excludeId, 40) || undefined;
        const ownRow = b.excludeToken ? await rowByToken(b.excludeToken) : null;
        if (ownRow) excludeId = ownRow.id;
        const staff = b.staffToken ? await staffAuth(b) : null;
        // Own-row move: allow that booking's type even if hidden now,
        // at its booked length. Staff: any type.
        const res = await slotsFor(clean(b.date, 10), clean(b.typeId, 40),
          excludeId, !!staff, {
            allowHidden: !!staff ||
              (!!ownRow && ownRow.type_id === clean(b.typeId, 40)),
            durationMinutes: ownRow && ownRow.type_id === clean(b.typeId, 40)
              ? (bookedMinutes(ownRow) ?? undefined) : undefined,
            // Override slots only for a valid staff login.
            override: !!staff && b.override === true });
        if (!res) return fail(req, "Pick a type and date.");
        if ((res as any).dbError) return fail(req, "Times could not load. Please try again or call/text 718-372-2229.", 500);
        return json(req, { ok: true, ...res,
          slots: res.slots.map((s: any) => ({ startsAt: s.startsAt,
            label: fmtTime(s.startsAt), seatsLeft: s.seatsLeft,
            seatsTotal: s.seatsTotal,
            // Warnings only ever set on staff-override slots.
            ...(staff ? { warning: s.warning ?? null,
              warningLevel: s.warningLevel ?? null } : {}) })) });
      }
      case "book": {
        if (await rateLimited(`appt-book:${ip}`, 10))
          return fail(req, "Too many tries. Please wait or call/text 718-372-2229.", 429);
        return await createBooking(req, b, "online");
      }
      case "manage": {
        const row = await rowByToken(b.token);
        if (!row) return fail(req, "Appointment not found.", 404);
        return json(req, { ok: true, ...publicView(row, await getTypes()) });
      }
      case "manage-confirm": {
        const row = await rowByToken(b.token);
        if (!row) return fail(req, "Appointment not found.", 404);
        return await confirmRow(req, row);
      }
      case "manage-cancel": {
        const row = await rowByToken(b.token);
        if (!row) return fail(req, "Appointment not found.", 404);
        return await cancelRow(req, row, "customer");
      }
      case "manage-reschedule": {
        const row = await rowByToken(b.token);
        if (!row) return fail(req, "Appointment not found.", 404);
        return await rescheduleRow(req, row, clean(b.startsAt, 40), "customer");
      }
      case "manage-change-type": {
        const row = await rowByToken(b.token);
        if (!row) return fail(req, "Appointment not found.", 404);
        return await changeTypeRow(req, row, clean(b.typeId, 40), "customer");
      }
      case "staff-list": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const from = clean(b.from, 40) || new Date().toISOString();
        const to = clean(b.to, 40) ||
          new Date(Date.now() + 14 * 86400_000).toISOString();
        const { data, error } = await db.from("appointments").select("*")
          .gte("starts_at", from).lt("starts_at", to)
          .order("starts_at", { ascending: true }).limit(500);
        if (error) return fail(req, "Could not load appointments.", 500);
        const [minchaSettings, blockRules, types] = await Promise.all([
          getMinchaSettings(true), listBlockRules(), getTypes(true)]);
        return json(req, { ok: true, staff: staff.name,
          appointmentTypes: (types ?? []).map(typeView),
          appointmentTypesError: !types,
          appointments: (await ensureManageLinks(data ?? []))
            .map((r: any) => staffView(r, types)),
          minchaSettings: minchaSettings ?? {
            beforeMinutes: MINCHA_DEFAULT_BEFORE_MIN,
            durationMinutes: MINCHA_DEFAULT_MINUTES },
          minchaSettingsError: !minchaSettings,
          seatSettings: minchaSettings?.seats ?? { ...SEAT_DEFAULTS },
          seatSettingsError: !minchaSettings,
          bufferSettings: { bufferMinutes:
            minchaSettings?.bufferMinutes ?? BUFFER_DEFAULT_MIN },
          bufferSettingsError: !minchaSettings,
          minchaBlocks: await minchaBlocksForRange(
            new Date(from).getTime(), new Date(to).getTime(), minchaSettings),
          blockRules: (blockRules ?? []).map(blockRuleView),
          blockRulesError: !blockRules });
      }
      case "staff-mincha-settings": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const beforeMinutes = Number(b.beforeMinutes);
        const durationMinutes = Number(b.durationMinutes);
        if (!validMinchaSettings(beforeMinutes, durationMinutes))
          return fail(req, "Enter whole minutes: before sunset 0–240, blocked for 0–240.");
        const { error } = await db.from("appointment_settings").upsert({
          id: 1, mincha_before_min: beforeMinutes,
          mincha_minutes: durationMinutes,
          updated_at: new Date().toISOString(), updated_by: staff.name,
        }, { onConflict: "id" });
        if (error) {
          console.error("appointments mincha settings save", error.code ?? "");
          return fail(req, "Could not save Mincha settings.", 500);
        }
        // Refresh whole settings so cached seats stay correct too.
        minchaSettingsCache = null;
        await getMinchaSettings(true);
        await audit("appt-mincha-settings", `appt-mincha:${ip}`,
          { by: staff.name, beforeMinutes, durationMinutes });
        return json(req, { ok: true,
          minchaSettings: { beforeMinutes, durationMinutes } });
      }
      case "staff-buffer-settings": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const bufferMinutes = Number(b.bufferMinutes);
        if (!validBufferMinutes(bufferMinutes))
          return fail(req, "Enter whole buffer minutes from 0 to 240.");
        const { error } = await db.from("appointment_settings").upsert({
          id: 1, buffer_minutes: bufferMinutes,
          updated_at: new Date().toISOString(), updated_by: staff.name,
        }, { onConflict: "id" });
        if (error) {
          console.error("appointments buffer settings save", error.code ?? "");
          return fail(req, "Could not save buffer.", 500);
        }
        // Existing bookings keep their busy_until snapshot; the new
        // buffer applies to future bookings/moves/length changes.
        minchaSettingsCache = null;
        const settings = await getMinchaSettings(true);
        await audit("appt-buffer-settings", `appt-buffer:${ip}`,
          { by: staff.name, bufferMinutes });
        return json(req, { ok: true, bufferSettings: { bufferMinutes:
          settings?.bufferMinutes ?? bufferMinutes } });
      }
      case "staff-seat-settings": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const seats: SeatSettings = {
          layette: Number(b.layetteSeats), gear: Number(b.gearSeats),
          registry: Number(b.registrySeats), furniture: Number(b.furnitureSeats) };
        if (!validSeatSettings(seats))
          return fail(req, "Enter whole seats from 1 to 10 for each service.");
        const { error } = await db.from("appointment_settings").upsert({
          id: 1, layette_seats: seats.layette, gear_seats: seats.gear,
          registry_seats: seats.registry, furniture_seats: seats.furniture,
          updated_at: new Date().toISOString(), updated_by: staff.name,
        }, { onConflict: "id" });
        if (error) {
          console.error("appointments seat settings save", error.code ?? "");
          return fail(req, "Could not save seats.", 500);
        }
        // Keep the types table seat groups in sync (legacy action;
        // the types box is the main seats editor now).
        for (const g of ["layette", "gear", "registry", "furniture"] as SeatGroup[])
          await db.from("appointment_types").update({
            seats: seats[g], updated_at: new Date().toISOString(),
            updated_by: staff.name }).eq("seat_group", g);
        typesCache = null;
        // Refresh the whole settings cache so Mincha + seats stay in sync.
        minchaSettingsCache = null;
        const settings = await getMinchaSettings(true);
        await audit("appt-seat-settings", `appt-seats:${ip}`,
          { by: staff.name, seats });
        return json(req, { ok: true,
          seatSettings: settings?.seats ?? seats });
      }
      case "staff-type-save": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const id = clean(b.id, 40);
        const label = clean(b.label, 80);
        const blurb = clean(b.blurb, 300);
        const minutes = Number(b.minutes);
        const seats = Number(b.seats);
        const noticeHours = b.noticeHours === undefined
          ? NOTICE_DEFAULT_HOURS : Number(b.noticeHours);
        const showToCustomers = b.showToCustomers !== false;
        if (!label) return fail(req, "Enter an appointment name.");
        if (!Number.isInteger(minutes) || minutes < 15 || minutes > 480 ||
            minutes % 5 !== 0)
          return fail(req, "Enter duration in minutes, 15 to 480 (steps of 5).");
        if (!Number.isInteger(seats) || seats < 1 || seats > 10)
          return fail(req, "Enter whole seats from 1 to 10.");
        if (!validNoticeHours(noticeHours))
          return fail(req, "Enter notice hours from 0 to 168 (quarter hours, e.g. 0, 2, 4, 24).");
        const existing = await getTypes(true);
        if (!existing) return fail(req, "Could not load appointment types.", 500);
        const nowIso = new Date().toISOString();
        let saved: any = null;
        if (id) {
          const cur = typeMap(existing).get(id);
          if (!cur) return fail(req, "Appointment type not found.", 404);
          // Seat group never changes on edit (both Layette lengths
          // keep sharing); seats update the whole group together.
          const { data, error } = await db.from("appointment_types")
            .update({ label, blurb, minutes, seats, notice_hours: noticeHours,
              show_to_customers: showToCustomers,
              updated_at: nowIso, updated_by: staff.name })
            .eq("id", id).select("*").single();
          if (error || !data) {
            console.error("appointments type save", error?.code ?? "");
            return fail(req, "Could not save appointment type.", 500);
          }
          saved = data;
          await db.from("appointment_types").update({ seats,
            updated_at: nowIso, updated_by: staff.name })
            .eq("seat_group", cur.seatGroup).neq("id", id);
          // Keep legacy seat settings in sync for the 4 seed groups.
          if ((["layette", "gear", "registry", "furniture"] as string[])
              .includes(cur.seatGroup))
            await db.from("appointment_settings").upsert({ id: 1,
              [`${cur.seatGroup}_seats`]: seats, updated_at: nowIso,
              updated_by: staff.name }, { onConflict: "id" });
        } else {
          // New type: own seat group, slug id from the name.
          const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "").slice(0, 32) || "appointment";
          let newId = base, n = 2;
          while (typeMap(existing).has(newId) || newId === "block")
            newId = `${base}-${n++}`;
          const sortOrder = Math.max(0, ...existing.map((t) => t.sortOrder)) + 10;
          const { data, error } = await db.from("appointment_types")
            .insert({ id: newId, label, notice_hours: noticeHours,
              blurb: blurb || "In person at Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223.",
              minutes, seats, seat_group: newId,
              show_to_customers: showToCustomers, sort_order: sortOrder,
              created_by: staff.name, updated_by: staff.name })
            .select("*").single();
          if (error || !data) {
            console.error("appointments type add", error?.code ?? "");
            return fail(req, "Could not add appointment type.", 500);
          }
          saved = data;
        }
        typesCache = null; minchaSettingsCache = null;
        const types = await getTypes(true);
        await audit(id ? "appt-type-edited" : "appt-type-added",
          `appt-type-save:${ip}`, { by: staff.name, id: saved.id,
            label, minutes, seats, showToCustomers, noticeHours });
        return json(req, { ok: true,
          appointmentTypes: (types ?? []).map(typeView),
          type: types ? typeView(typeMap(types).get(saved.id)!) : null });
      }

      case "staff-type-delete-check":
      case "staff-type-delete": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const id = clean(b.id, 40);
        if (!id) return fail(req, "Pick an appointment type.");
        const existing = await getTypes(true);
        if (!existing) return fail(req, "Could not load appointment types.", 500);
        const cur = typeMap(existing).get(id);
        if (!cur) return fail(req, "Appointment type not found.", 404);
        const counts = await typeDeleteCounts(id);
        if (!counts) return fail(req, "Could not check appointments for this type.", 500);
        const isLast = existing.length <= 1;
        const canDelete = !isLast && counts.upcoming === 0;
        if (action === "staff-type-delete-check")
          return json(req, { ok: true, id, label: cur.label, ...counts,
            isLast, canDelete });
        if (clean(b.confirm, 20) !== "DELETE")
          return fail(req, "Type DELETE to confirm.");
        if (isLast)
          return fail(req, "Cannot delete. At least one appointment style must remain.", 409);
        if (counts.upcoming > 0)
          return fail(req, `Cannot delete yet. This style has ${counts.upcoming} upcoming appointment${counts.upcoming === 1 ? "" : "s"}. Move or cancel those first, or hide the type instead.`, 409);
        const { data, error } = await db.from("appointment_types")
          .delete().eq("id", id).select("id,label").single();
        if (error || !data) {
          console.error("appointments type delete", error?.code ?? "");
          return fail(req, "Could not delete appointment type.", 500);
        }
        typesCache = null; minchaSettingsCache = null;
        const types = await getTypes(true);
        await audit("appt-type-deleted", `appt-type-delete:${ip}`,
          { by: staff.name, id, label: cur.label, ...counts });
        return json(req, { ok: true, deletedId: id, label: cur.label,
          ...counts, appointmentTypes: (types ?? []).map(typeView) });
      }
      case "staff-block-rule-save": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const label = clean(b.label, 80) || "Blocked";
        const repeat = clean(b.repeat, 20);
        const startDate = clean(b.startDate, 10);
        let endDate = clean(b.endDate, 10) || null;
        const startMinutes = Number(b.startMinutes);
        const endMinutes = Number(b.endMinutes);
        const weekdays = Array.isArray(b.weekdays)
          ? [...new Set(b.weekdays.map((x: any) => Number(x)))]
              .filter((x: number) => Number.isInteger(x) && x >= 0 && x <= 6)
              .sort((a: number, c: number) => a - c)
          : [];
        const dateOk = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) &&
          !isNaN(Date.parse(d + "T12:00:00Z"));
        if (!BLOCK_REPEATS.includes(repeat) || !dateOk(startDate) ||
            (endDate !== null && !dateOk(endDate)))
          return fail(req, "Pick one-time, every day, or every week, and a date.");
        if (!clean(b.id, 40) && startDate < nyDateStr(Date.now()))
          return fail(req, "Pick a future date. Blocked times only apply going forward.");
        if (!Number.isInteger(startMinutes) || !Number.isInteger(endMinutes) ||
            startMinutes < 0 || endMinutes > 24 * 60 || endMinutes <= startMinutes ||
            endMinutes - startMinutes > 12 * 60)
          return fail(req, "Pick a start and end time on the same day (up to 12 hours).");
        if (repeat === "once") endDate = startDate;
        if (repeat === "weekly" && !weekdays.length)
          return fail(req, "Pick at least one day of the week.");
        if (endDate && (endDate < startDate ||
            Date.parse(endDate) - Date.parse(startDate) > 730 * 86400_000))
          return fail(req, "Repeat-until date must be after the first date (up to 2 years).");
        const row = { label, repeat, start_date: startDate, end_date: endDate,
          weekdays: repeat === "weekly" ? weekdays : [],
          start_minutes: startMinutes,
          duration_minutes: endMinutes - startMinutes,
          active: true, updated_at: new Date().toISOString(),
          updated_by: staff.name };
        const id = clean(b.id, 40);
        const query = id
          ? db.from("appointment_block_rules").update(row).eq("id", id)
          : db.from("appointment_block_rules")
              .insert({ ...row, created_by: staff.name });
        const { data, error } = await query.select("*").single();
        if (error || !data) {
          console.error("appointments block rule save", error?.code ?? "");
          return fail(req, id ? "Blocked time not found." : "Could not save blocked time.",
            id ? 404 : 500);
        }
        await audit(id ? "appt-block-rule-edited" : "appt-block-rule-added",
          `appt-block-rule:${ip}`, { by: staff.name, id: data.id, repeat });
        return json(req, { ok: true, blockRule: blockRuleView(data) });
      }
      case "staff-block-rule-delete": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const { data, error } = await db.from("appointment_block_rules")
          .delete().eq("id", clean(b.id, 40)).select("id").single();
        if (error || !data) return fail(req, "Blocked time not found.", 404);
        await audit("appt-block-rule-deleted", `appt-block-rule:${ip}`,
          { by: staff.name, id: data.id });
        return json(req, { ok: true });
      }
      case "staff-add": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        return await createBooking(req, b, "staff", staff.name);
      }
      case "staff-block": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const sMs = new Date(clean(b.startsAt, 40)).getTime();
        const eMs = new Date(clean(b.endsAt, 40)).getTime();
        if (isNaN(sMs) || isNaN(eMs) || eMs <= sMs)
          return fail(req, "Pick block start and end.");
        const { data, error } = await db.from("appointments").insert({
          public_code: publicCode(), type_id: "block", status: "blocked",
          starts_at: new Date(sMs).toISOString(), ends_at: new Date(eMs).toISOString(),
          busy_until: new Date(eMs).toISOString(),
          name: clean(b.note, 80) || "Blocked", phone: "", source: "staff",
          note: clean(b.note, 300) || null, text_status: "none", reminder_status: "none",
        }).select("*").single();
        if (error) {
          if (String(error.code) === "23P01" ||
              /seats full|overlap/i.test(error.message ?? ""))
            return fail(req, "That block overlaps an appointment. Cancel/move it first.", 409);
          return fail(req, "Could not save block.", 500);
        }
        await audit("appt-blocked", `appt-block:${ip}`, { by: staff.name });
        return json(req, { ok: true, ...staffView(data, await getTypes()) });
      }
      case "staff-cancel": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const { data: row } = await db.from("appointments").select("*")
          .eq("id", clean(b.id, 40)).maybeSingle();
        if (!row) return fail(req, "Not found.", 404);
        return await cancelRow(req, row, staff.name);
      }
      case "staff-reschedule": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const { data: row } = await db.from("appointments").select("*")
          .eq("id", clean(b.id, 40)).maybeSingle();
        if (!row) return fail(req, "Not found.", 404);
        return await rescheduleRow(req, row, clean(b.startsAt, 40), staff.name,
          b.override === true);
      }
      case "staff-change-type": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const { data: row } = await db.from("appointments").select("*")
          .eq("id", clean(b.id, 40)).maybeSingle();
        if (!row) return fail(req, "Not found.", 404);
        return await changeTypeRow(req, row, clean(b.typeId, 40), staff.name);
      }
      case "staff-mark-text-sent": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const { error } = await db.from("appointments")
          .update({ text_status: "sent" }).eq("id", clean(b.id, 40));
        if (error) return fail(req, "Could not save.", 500);
        return json(req, { ok: true });
      }
      case "staff-needs-action": {
        // Gift staff Needs action box: day-before reminders (today
        // or tomorrow, NY) whose reminder text is still pending and whose
        // customer has not confirmed (Mike Dec 24). Same staff login
        // token as the gift staff page. Email reminder unchanged.
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const nowMs = Date.now();
        const { data, error } = await db.from("appointments").select("*")
          .eq("status", "booked").eq("reminder_status", "pending")
          .is("confirmed_at", null)
          .gt("starts_at", new Date(nowMs).toISOString())
          .lte("starts_at", new Date(nowMs + NEEDS_ACTION_QUERY_MS).toISOString())
          .order("starts_at", { ascending: true }).limit(100);
        if (error) return fail(req, "Could not load appointment reminders.", 500);
        const rows = (data ?? []).filter((r: any) => needsActionDue(r, nowMs));
        const types = await getTypes();
        return json(req, { ok: true, count: rows.length,
          appointments: (await ensureManageLinks(rows))
            .map((r: any) => staffView(r, types)) });
      }
      case "staff-mark-reminder-sent": {
        const staff = await staffAuth(b);
        if (!staff) return fail(req, "Log in first.", 403);
        const { error } = await db.from("appointments")
          .update({ reminder_status: "sent", reminder_sent_at: new Date().toISOString() })
          .eq("id", clean(b.id, 40)).eq("status", "booked");
        if (error) return fail(req, "Could not save.", 500);
        return json(req, { ok: true });
      }
      case "reminder-email-check":
        return await reminderEmailCheck(req, b);
      default:
        return fail(req, "Unknown action.", 404);
    }
  } catch (e) {
    console.error("appointments", action, String(e).slice(0, 300));
    return fail(req, "Something went wrong. Please call/text 718-372-2229.", 500);
  }
});
