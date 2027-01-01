// Baby Central gift certificate backend — Supabase Edge Function (Deno/TS).
// Dec 17, 2026. NOT deployed. No secrets in code: env only.
//
// Mike's flow: staff send buyer a link -> buyer searches the customer
// by CELL NUMBER first (name fallback) -> picks the masked result ->
// amount + who it is from + message -> pays on Stripe Checkout (card /
// Apple Pay / Google Pay, never a card number by phone) -> webhook ->
// money added as a deposit to that customer's Lightspeed credit
// account + note appended on the customer (who gave + how much) ->
// recipient gets a text. No recipient email anywhere.
//
// Reuses kiosk patterns/tables in the same Supabase project:
// kiosk_oauth_tokens (Lightspeed OAuth, already connected Dec 17 2026),
// kiosk_staff_pins (per-worker PINs), kiosk_audit (rate limits/audit).
// New tables: sql/schema.sql (gift_money_orders/events/search_tokens).
//
// Actions (POST JSON {action,...}):
//   health | search-customer | create-checkout | create-manual |
//   stripe-config | create-payment-intent (embedded card, no email) |
//   create-multi-checkout | multi-claim | multi-status (pay once) |
//   manual-claim | gift-status |
//   staff-login | staff-logout | staff-create-user |
//   staff-unlock (PIN bootstrap only, until first user exists) |
//   staff-search | staff-resend-text | staff-resend-receipt |
//   staff-retry | staff-confirm-manual | staff-manual-not-seen |
//   staff-mark-text-sent | staff-archive | staff-cancel-order |
//   staff-unarchive | staff-groups |
//   staff-group-confirm | staff-group-not-seen |
//   staff-group-cancel | staff-group-close | staff-group-resend-receipt |
//   staff-group-archive | staff-group-unarchive |
//   staff-birth-list | staff-birth-approve | staff-birth-reject |
//   staff-birth-archive | staff-birth-unarchive | staff-birth-tv |
//   staff-birth-parent-yes (parents replied YES to WhatsApp/TV) |
//   staff-birth-edit (fix live announcement/TV baby) |
//   staff-birth-manual (staff add baby by hand, no gift card) |
//   tv-babies (public read: staff-approved birth babies for TV board) |
//   staff-birth-redeem retired (BABY gift card redeemed in Lightspeed)
//   staff-registries | staff-registry-detail |
//   staff-registry-archive | staff-registry-unarchive |
//   staff-quote-lookup | staff-quote-to-registry |
//   daily-summary (cron secret header, 6:30 PM NY collected total) |
//   return-alert-check / return-alert-enable / return-alert-report-email |
//   (cron secret, Mike Dec 22 2026; report = last-60-days list to Mike only) |
//   muse-pending-texts | muse-mark-text-sent (Muse signature headers:
//   Muse sends waiting recipient texts in Ikeono, Mike Dec 21 2026)
//   muse-pending-birth-images | muse-mark-birth-image-sent (Muse
//   signature: auto WhatsApp birth image to Mike, Dec 23 2026)
//   staff-text-* (own texting inbox/queue/special/optouts, staff login) |
// Stripe webhook: POST ?action=stripe-webhook (raw body, signed).
// Telnyx webhook: POST ?action=text-webhook&provider=telnyx (Ed25519).

import { createClient } from "jsr:@supabase/supabase-js@2";

const env = (k: string) => Deno.env.get(k) ?? "";
const SUPABASE_URL = env("SUPABASE_URL");
function resolveServiceKey(): { key: string; source: string } {
  const raw = env("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const named = parsed?.default ?? Object.values(parsed ?? {})[0];
      if (typeof named === "string" && named) return { key: named, source: "SUPABASE_SECRET_KEYS" };
    } catch { console.error("gift-money env SUPABASE_SECRET_KEYS is not valid JSON"); }
  }
  const legacy = env("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return { key: legacy, source: "SUPABASE_SERVICE_ROLE_KEY" };
  return { key: "", source: "none" };
}
const { key: SERVICE_KEY, source: SERVICE_KEY_SOURCE } = resolveServiceKey();
const LS_CLIENT_ID = env("LIGHTSPEED_CLIENT_ID");
const LS_CLIENT_SECRET = env("LIGHTSPEED_CLIENT_SECRET");
const LS_ACCOUNT_ID = env("LIGHTSPEED_ACCOUNT_ID");
const LS_SHOP_ID = env("LIGHTSPEED_SHOP_ID");
const LS_EMPLOYEE_ID = env("LIGHTSPEED_EMPLOYEE_ID");
const LS_REGISTER_ID = env("LIGHTSPEED_REGISTER_ID");
// Optional: payment type that records the Stripe money in Lightspeed.
// Create one in Retail named "Gift Money - Stripe" and set its ID, or
// leave unset and the backend finds it by name, else falls back to the
// Credit Card type (flagged in the order error/audit for accounting).
const LS_GIFT_PAYMENT_TYPE_ID = env("LIGHTSPEED_GIFT_PAYMENT_TYPE_ID");
const STRIPE_SECRET_KEY = env("STRIPE_SECRET_KEY");
// Publishable key for embedded card pay (Payment Element). Public
// by design; set STRIPE_PUBLISHABLE_KEY in Edge Function secrets.
const STRIPE_PUBLISHABLE_KEY = env("STRIPE_PUBLISHABLE_KEY");
const STRIPE_WEBHOOK_SECRET = env("STRIPE_WEBHOOK_SECRET");
const STAFF_PIN_SHA256 = env("STAFF_PIN_SHA256");
// Mike: separate URL. Primary gift.mystrollers.com;
// gift.babycentralny.com alias redirects to it (see README DNS).
// DNS for gift.mystrollers.com is NOT set yet (Dec 17 2026: Stripe
// success return landed on a DNS error after a real payment). Until
// the CNAME exists, never send buyers there: return them to the page
// they actually came from (request Origin), falling back to the
// temporary GitHub Pages link. Once DNS is live, buyers arriving via
// gift.mystrollers.com get that origin back automatically.
const TEMP_GIFT_PAGE_URL = "https://mystrollers.github.io/baby-central-gift/";
const GIFT_PAGE_URL = env("GIFT_PAGE_URL") || TEMP_GIFT_PAGE_URL;
const ALLOWED_ORIGINS = Array.from(new Set([
  ...(env("GIFT_ALLOWED_ORIGINS") ||
    "https://mystrollers.github.io,https://app.mystrollers.com,https://gift.mystrollers.com,http://gift.mystrollers.com")
    .split(",").map((s) => s.trim()).filter(Boolean),
  // Own search results page (Mike Dec 29, 2026): search-event beacon
  // must work from search.mystrollers.com even if the env list is set.
  "https://search.mystrollers.com",
  // Own product page (Mike Dec 29, 2026): variant resolver + true
  // stock (search-config) must work from product.mystrollers.com.
  "https://product.mystrollers.com",
  // Category variation thumbs (Mike Dec 30, 2026): the resolver is
  // called from Lightspeed category pages on www.mystrollers.com
  // (apex too). Without these, CORS blocked the response and the
  // variation row stayed blank even though the resolver returned
  // variants (verified Dec 30: www origin got ACAO github.io).
  "https://www.mystrollers.com",
  "https://mystrollers.com",
]));
function giftPageUrl(req: Request): string {
  const origin = (req.headers.get("origin") ?? "").replace(/\/+$/, "");
  // GitHub Pages origin has no path; the gift page lives in the repo folder.
  if (origin === "https://mystrollers.github.io") return TEMP_GIFT_PAGE_URL;
  // Any other allowed origin (gift.mystrollers.com once DNS is live,
  // or a future custom domain) hosts the page at its root. The app
  // origin does not host the gift page, so it falls through.
  if (origin && origin !== "https://app.mystrollers.com" &&
      origin !== "https://search.mystrollers.com" &&
      origin !== "https://product.mystrollers.com" &&
      origin !== "https://www.mystrollers.com" &&
      origin !== "https://mystrollers.com" &&
      ALLOWED_ORIGINS.includes(origin)) {
    return `${origin}/`;
  }
  // No usable Origin: env override, but never the gift domain while
  // its DNS is unset — that is the exact failure this fixes.
  if (GIFT_PAGE_URL && !GIFT_PAGE_URL.startsWith("https://gift.mystrollers.com")) {
    return GIFT_PAGE_URL.endsWith("/") ? GIFT_PAGE_URL : `${GIFT_PAGE_URL}/`;
  }
  return TEMP_GIFT_PAGE_URL;
}
const MIN_CENTS = Math.max(100, Number(env("GIFT_MIN_CENTS")) || 1500);   // $15 (Mike Dec 30, 2026)
const MAX_CENTS = Math.min(200000, Number(env("GIFT_MAX_CENTS")) || 100000); // $1,000
// Text provider: ikeono | twilio | manual (default manual = staff queue,
// nothing breaks before a provider is connected).
// Staff email on every completed gift (Mike Dec 17 2026): Resend,
// same key as registry/kiosk. Recipients env-overridable.
const RESEND_API_KEY = env("RESEND_API_KEY");
const GIFT_NOTIFY_EMAILS = ["orders1@mystrollers.com"];
const GIFT_EMAIL_FROM = "Baby Central <support@mystrollers.com>";
const TEXT_PROVIDER = (env("TEXT_PROVIDER") || "manual").toLowerCase();
const IKEONO_API_KEY = env("IKEONO_API_KEY");
const IKEONO_API_BASE = env("IKEONO_API_BASE") || "https://api.ikeono.com";
const TWILIO_ACCOUNT_SID = env("TWILIO_ACCOUNT_SID");
const TWILIO_AUTH_TOKEN = env("TWILIO_AUTH_TOKEN");
const TWILIO_FROM = env("TWILIO_FROM_NUMBER"); // E.164, A2P-registered
const LS_API = "https://api.lightspeedapp.com/API/V3";
// Lightspeed eCom (C-Series) API for item-only Price Match codes
// (Mike Dec 24 2026): key/secret from eCom back office
// Settings > Developers > API keys, write permission for discounts.
// Never in code/chat; Supabase Edge Function secrets only.
const ECOM_API_KEY = env("LIGHTSPEED_ECOM_API_KEY");
const ECOM_API_SECRET = env("LIGHTSPEED_ECOM_API_SECRET");
const ECOM_API_BASE = (env("LIGHTSPEED_ECOM_API_BASE") ||
  "https://api.shoplightspeed.com/us").replace(/\/+$/, "");
const LS_AUTH = "https://cloud.lightspeedapp.com/auth/oauth";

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
function logDbError(stage: string, error: any) {
  if (error) console.error("gift-money db", stage, error.code ?? "", String(error.message ?? error).slice(0, 300));
}
function normalizeIp(value: string): string {
  let ip = value.trim().toLowerCase().replace(/^"|"$/g, "");
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  const v4 = ip.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/);
  if (v4) return v4[1];
  return ip.replace(/^\[|\](?::\d+)?$/g, "");
}
function clientIp(req: Request): string {
  // Supabase Edge: x-forwarded-for is "client, proxy, ..." — the
  // FIRST entry is the visitor; the last is a proxy (bug Dec 24:
  // store entry GM-GA7P showed no POS label). cf/x-real-ip win.
  for (const h of ["cf-connecting-ip", "true-client-ip", "x-real-ip", "x-client-ip"]) {
    const v = req.headers.get(h);
    if (v) return normalizeIp(v.split(",")[0]);
  }
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return normalizeIp(xff.split(",")[0]);
  const fwd = req.headers.get("forwarded");
  const m = fwd?.match(/for="?([^;,"]+)/i);
  if (m) return normalizeIp(m[1]);
  return "unknown";
}
// Mike Dec 24 2026: staff page shows where a gift was entered.
// Store POS public IP gets a plain label; every other entry shows
// its IP. Staff-only views expose this; public gift/group views do not.
const BABY_CENTRAL_POS_IP = "71.183.120.29";
const enteredIp = (ip: string) => ip && ip !== "unknown" ? ip : null;
// Mike Dec 24 2026: add city/state after IP/POS on staff page.
// Geo is staff-view only (never checkout/payment, so money paths
// never wait on it), cached in memory per Edge instance, short
// timeout, failures just show the IP alone. Store POS is known:
// Brooklyn, NY — no lookup needed. IP geolocation is approximate
// (carrier/VPN can shift the city); staff display only.
type EnteredGeo = { city: string; state: string } | null;
const enteredGeoCache = new Map<string, { geo: EnteredGeo; expires: number }>();
const isPublicIp = (ip: string) => {
  if (!ip || ip === "unknown") return false;
  if (ip.includes(":")) return !/^(::1|fe80:|f[cd])/i.test(ip);
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return !(p[0] === 10 || p[0] === 127 || p[0] === 0 ||
    (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) || (p[0] === 169 && p[1] === 254) ||
    (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224);
};
async function lookupEnteredGeo(ip: string): Promise<EnteredGeo> {
  if (ip === BABY_CENTRAL_POS_IP) return { city: "Brooklyn", state: "NY" };
  if (!isPublicIp(ip)) return null;
  const hit = enteredGeoCache.get(ip);
  if (hit && hit.expires > Date.now()) return hit.geo;
  let geo: EnteredGeo = null;
  try {
    const r = await fetchTimeout(`https://ipwho.is/${encodeURIComponent(ip)}`, {}, 1500);
    const d: any = r.ok ? await r.json() : null;
    if (d?.success !== false && d?.city) {
      const state = clean(d.region_code, 10) || clean(d.region, 40);
      geo = { city: clean(d.city, 80), state };
      if (!geo.city) geo = null;
    }
  } catch { geo = null; }
  enteredGeoCache.set(ip, { geo, expires: Date.now() + (geo ? 7 * 864e5 : 36e5) });
  if (enteredGeoCache.size > 500) enteredGeoCache.clear();
  return geo;
}
const enteredIpView = (value: unknown, geo?: EnteredGeo) => {
  const ip = normalizeIp(clean(value, 80));
  const inStore = ip === BABY_CENTRAL_POS_IP;
  const g = geo ?? (inStore ? { city: "Brooklyn", state: "NY" } : null);
  const location = g?.city ? (g.state ? `${g.city}, ${g.state}` : g.city) : null;
  return {
    enteredIp: ip || null,
    enteredInStore: inStore,
    enteredCity: g?.city ?? null,
    enteredState: g?.state ?? null,
    enteredLocation: location,
    enteredLabel: !ip ? "IP: not recorded"
      : inStore ? `Entered in Baby Central POS${location ? ` · ${location}` : ""}`
      : `IP: ${ip}${location ? ` · ${location}` : ""}`,
  };
};
// Enrich staff views in place: unique IPs only, capped, batched.
async function enrichEnteredGeo(views: any[]) {
  const ips = [...new Set(views.map((v) => v?.enteredIp).filter(Boolean))]
    .filter((ip: string) => ip !== BABY_CENTRAL_POS_IP && isPublicIp(ip)).slice(0, 30);
  const found = new Map<string, EnteredGeo>();
  for (let i = 0; i < ips.length; i += 6) {
    const batch = ips.slice(i, i + 6);
    const geos = await Promise.all(batch.map((ip: string) => lookupEnteredGeo(ip)));
    batch.forEach((ip: string, j: number) => found.set(ip, geos[j]));
  }
  for (const v of views)
    if (v?.enteredIp && found.has(v.enteredIp))
      Object.assign(v, enteredIpView(v.enteredIp, found.get(v.enteredIp)));
}
function cors(req: Request) {
  const origin = req.headers.get("origin") ?? "";
  const allow = ALLOWED_ORIGINS.includes("*") || ALLOWED_ORIGINS.includes(origin)
    ? origin || "*" : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "content-type, authorization, x-muse-timestamp, x-muse-signature",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  };
}
const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...cors(req) } });
const fail = (req: Request, msg: string, status = 400) => json(req, { error: msg }, status);
const GENERIC = "Something went wrong. Please call Baby Central at 718-372-2229.";
const digits = (s: unknown) => String(s ?? "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
const clean = (s: unknown, max = 200) => String(s ?? "").trim().replace(/\s+/g, " ").slice(0, max);
// Mike Dec 21 2026: remove emoji from customer gift messages so they
// cannot break the Lightspeed note (GM-9ZJK pink heart) or anything
// downstream. Words/punctuation/presets kept; names are NOT stripped.
// Covers pictograph blocks, dingbats/misc symbols, flags (regional
// indicators are inside 1F000-1FAFF), skin tones, variation
// selectors, ZWJ sequences, keycaps, and tag characters.
const stripEmoji = (s: unknown) => String(s ?? "")
  .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2300}-\u{23FF}\u{2B00}-\u{2BFF}\uFE0E\uFE0F\u200D\u20E3\u{E0020}-\u{E007F}]/gu, "");
const cleanMessage = (s: unknown, max = 240) => clean(stripEmoji(s), max);
const isEmail = (s: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);
const money = (cents: number) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;
const asArray = (v: any) => (Array.isArray(v) ? v : v ? [v] : []);
const isTrue = (v: any) => v === true || v === "true";
const notArchived = (x: any) => x && !isTrue(x.archived);
async function sha256(s: string) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hmacHex(secret: string, msg: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const timingSafeEq = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

// ---------- rate limit + audit (shared kiosk_audit) ----------
async function rateLimited(key: string, maxPerHour: number): Promise<boolean> {
  const since = new Date(Date.now() - 3600_000).toISOString();
  const { count, error } = await db.from("kiosk_audit").select("id", { count: "exact", head: true })
    .eq("rate_key", key).gte("created_at", since);
  logDbError("rate-limit", error);
  return (count ?? 0) >= maxPerHour;
}
async function audit(event: string, rateKey: string, detail: Record<string, unknown> = {}) {
  const { error } = await db.from("kiosk_audit").insert({ event, rate_key: rateKey, detail });
  logDbError("audit", error);
}

// ---------- Lightspeed (same OAuth connection as kiosk) ----------
// Stage-tagged Lightspeed errors: logs name the exact stage + status
// (never tokens/secrets); customers still see GENERIC.
class LsError extends Error {
  stage: string; status: number; lsMessage: string; retryAfterMs: number;
  constructor(stage: string, status: number, lsMessage: string, retryAfterMs = 0) {
    super(GENERIC); this.stage = stage; this.status = status;
    this.lsMessage = lsMessage; this.retryAfterMs = retryAfterMs;
  }
}
// SHARED TOKEN RACE (Dec 17 2026 night): gift-money and kiosk-quote
// share ONE kiosk_oauth_tokens row, and Lightspeed rotates the
// refresh token on every refresh. If both functions (or two warm
// isolates) refresh at once, one wins and the other's refresh is
// rejected — previously a plain Error, so search logs showed
// stage=unknown status=none and every search failed. Now: refresh
// failure re-reads the row and uses the newer token (retrying the
// refresh once with it if needed), saves are conditional on the
// refresh token we used so we never clobber a newer token, a 401
// invalidates the memory cache and retries once, and every failure
// is an LsError with a real stage/status for the logs.
let cachedToken = "", cachedTokenExp = 0;
let tokenInFlight: Promise<string> | null = null;
const tokenRowFresh = (row: any) =>
  row?.access_token && new Date(row.expires_at).getTime() > Date.now() + 60_000;
function cacheToken(row: any): string {
  cachedToken = row.access_token;
  cachedTokenExp = new Date(row.expires_at).getTime();
  return cachedToken;
}
async function readTokenRow(): Promise<any> {
  const { data, error } = await db.from("kiosk_oauth_tokens").select("*")
    .eq("provider", "lightspeed").maybeSingle();
  logDbError("token-lookup", error);
  if (!data) throw new LsError("token-lookup", 0, "no lightspeed token row");
  return data;
}
async function refreshOnce(refreshToken: string) {
  try {
    const r = await fetchTimeout(`${LS_AUTH}/token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token", client_id: LS_CLIENT_ID,
        client_secret: LS_CLIENT_SECRET, refresh_token: refreshToken,
      }),
    });
    const body = await r.json().catch(() => ({}));
    return { ok: r.ok && !!body.access_token, status: r.status, body,
      err: clean(body?.error_description ?? body?.error ?? "", 160) };
  } catch (e: any) {
    return { ok: false, status: 0, body: null as any,
      err: clean(e?.message ?? "refresh fetch failed", 160) };
  }
}
async function saveRefreshed(usedRefresh: string, t: any): Promise<string> {
  const expiresAt = new Date(Date.now() + (t.expires_in ?? 3600) * 1000).toISOString();
  // Conditional save: only if nobody else rotated since we read.
  const { data: saved, error } = await db.from("kiosk_oauth_tokens").update({
    access_token: t.access_token, refresh_token: t.refresh_token ?? usedRefresh,
    expires_at: expiresAt, updated_at: new Date().toISOString(),
  }).eq("provider", "lightspeed").eq("refresh_token", usedRefresh).select("provider");
  logDbError("token-refresh-save", error);
  if (!error && !(saved?.length)) {
    // Another isolate/function saved a newer token first; prefer it.
    const row = await readTokenRow().catch(() => null);
    if (tokenRowFresh(row)) return cacheToken(row);
    console.error("gift-money token save raced; using own refreshed token without overwriting");
  }
  cachedToken = t.access_token;
  cachedTokenExp = new Date(expiresAt).getTime();
  return cachedToken;
}
async function lsTokenInner(force: boolean, failedToken: string): Promise<string> {
  const row = await readTokenRow();
  // Row may already hold a newer token than the one that just failed
  // (kiosk refreshed it) — use it instead of refreshing again.
  if (tokenRowFresh(row) && (!force || row.access_token !== failedToken))
    return cacheToken(row);
  let usedRefresh = row.refresh_token;
  let attempt = await refreshOnce(usedRefresh);
  if (attempt.ok) return saveRefreshed(usedRefresh, attempt.body);
  console.error("gift-money lightspeed stage=token-refresh status=" + attempt.status,
    "message=" + attempt.err);
  // Lost a rotation race? Give the winner a moment to save, re-read,
  // and use/retry with the newer token exactly once.
  await new Promise((r) => setTimeout(r, 700));
  const row2 = await readTokenRow().catch(() => null);
  if (row2 && row2.refresh_token !== usedRefresh) {
    if (tokenRowFresh(row2)) return cacheToken(row2);
    usedRefresh = row2.refresh_token;
    attempt = await refreshOnce(usedRefresh);
    if (attempt.ok) return saveRefreshed(usedRefresh, attempt.body);
    console.error("gift-money lightspeed stage=token-refresh-retry status=" + attempt.status,
      "message=" + attempt.err);
  } else if (tokenRowFresh(row2) && row2.access_token !== failedToken) {
    return cacheToken(row2);
  }
  throw new LsError("token-refresh", attempt.status,
    attempt.err || "Lightspeed connection expired");
}
async function lsToken(force = false, failedToken = ""): Promise<string> {
  if (!force && cachedToken && cachedTokenExp > Date.now() + 60_000) return cachedToken;
  if (tokenInFlight) return tokenInFlight; // one refresh per isolate
  tokenInFlight = lsTokenInner(force, failedToken)
    .finally(() => { tokenInFlight = null; });
  return tokenInFlight;
}
let cachedAccountId = LS_ACCOUNT_ID, cachedShopId = LS_SHOP_ID,
  cachedEmployeeId = LS_EMPLOYEE_ID, cachedRegisterId = LS_REGISTER_ID;
async function accountId(): Promise<string> {
  if (cachedAccountId) return cachedAccountId;
  let token = await lsToken();
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch(`${LS_API}/Account.json`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    const body = await r.json().catch(() => ({}));
    const acct = asArray(body.Account)[0];
    if (r.ok && acct?.accountID) {
      cachedAccountId = String(acct.accountID);
      return cachedAccountId;
    }
    const msg = clean(body?.message ?? body?.error ?? JSON.stringify(body), 300);
    console.error("gift-money lightspeed stage=account-discover status=" + r.status,
      "message=" + msg);
    if (r.status === 401 && attempt === 0) { token = await lsToken(true, token); continue; }
    throw new LsError("account-discover", r.status, msg);
  }
  throw new LsError("account-discover", 0, "unreachable");
}
async function ls(path: string, init: RequestInit = {}, stage = path.split("?")[0]): Promise<any> {
  const acct = await accountId();
  let token = await lsToken();
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetchTimeout(`${LS_API}/Account/${acct}/${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
    });
    const body = await r.json().catch(() => ({}));
    if (r.ok) return body;
    const msg = clean(body?.message ?? body?.error ?? JSON.stringify(body), 300);
    console.error("gift-money lightspeed stage=" + stage, "status=" + r.status, "message=" + msg);
    // Stale/rotated access token: drop cache, take the row's newer
    // token or refresh, retry the request exactly once.
    if (r.status === 401 && attempt === 0) { token = await lsToken(true, token); continue; }
    const ra = r.headers.get("retry-after") ?? "";
    const retryAfterMs = /^\d+$/.test(ra) ? Number(ra) * 1000
      : Math.max(0, Date.parse(ra) - Date.now()) || 0;
    throw new LsError(stage, r.status, msg, retryAfterMs);
  }
  throw new LsError(stage, 0, "unreachable");
}
async function shopId(): Promise<string> {
  if (cachedShopId) return cachedShopId;
  const d = await ls("Shop.json?limit=10");
  const shop = asArray(d.Shop).find(notArchived) ?? asArray(d.Shop)[0];
  if (!shop?.shopID) throw new Error(GENERIC);
  cachedShopId = String(shop.shopID);
  return cachedShopId;
}
async function employeeId(): Promise<string> {
  if (cachedEmployeeId) return cachedEmployeeId;
  const d = await ls("Employee.json?limit=10");
  const emp = asArray(d.Employee).find(notArchived) ?? asArray(d.Employee)[0];
  if (!emp?.employeeID) throw new Error(GENERIC);
  cachedEmployeeId = String(emp.employeeID);
  return cachedEmployeeId;
}
async function registerId(): Promise<string> {
  if (cachedRegisterId) return cachedRegisterId;
  const sid = await shopId();
  const { data } = await db.from("kiosk_oauth_tokens").select("*")
    .eq("provider", "lightspeed-register").maybeSingle();
  try {
    const meta = JSON.parse(data?.access_token || "{}");
    if (meta.registerID && String(meta.shopID) === sid) {
      cachedRegisterId = String(meta.registerID);
      return cachedRegisterId;
    }
  } catch { /* rediscover below */ }
  const d = await ls("Register.json?limit=100", {}, "register-discover");
  const mine = asArray(d.Register)
    .filter((r: any) => String(r.shopID) === sid && notArchived(r) && r.registerID)
    .sort((a: any, b: any) => Number(a.registerID) - Number(b.registerID));
  const reg = mine.find((r: any) => isTrue(r.open)) ?? mine[0];
  if (!reg) throw new LsError("register-discover", 0, `no register for shop ${sid}`);
  cachedRegisterId = String(reg.registerID);
  return cachedRegisterId;
}

// ---------- customer search: CELL first, name fallback (Mike) ----------
// Public page, so results show only: full first + last name (Mike
// Dec 21 2026, so buyer can confirm the right person), city/state,
// phone last 4. No email, street address, balance, or
// customerID ever reaches the buyer. Picking a result mints an opaque
// single-use token (30 min) that maps server-side to the customer.
// Cell search needs the full 10 digits (exact match verified in code),
// so nobody can browse the customer list. Name fallback needs first
// AND last name. Rate limits + audit (query kind only, never the text).
const customerPhones = (c: any) => asArray(c?.Contact?.Phones?.ContactPhone)
  .map((x: any) => ({ number: clean(x.number, 40), useType: clean(x.useType, 20) }))
  .filter((x: any) => x.number);
function bestPhone(c: any): string {
  const phones = customerPhones(c);
  const mobile = phones.find((p: any) => /mobile|cell/i.test(p.useType) && phoneDigits(p.number).length === 10);
  const any10 = phones.find((p: any) => phoneDigits(p.number).length === 10);
  return phoneDigits((mobile ?? any10)?.number ?? "");
}
const fullName = (c: any) =>
  [c.firstName, c.lastName].map((x: any) => clean(x, 80)).filter(Boolean).join(" ") ||
  clean(c.company, 120);
function maskedCustomer(c: any) {
  const addr = asArray(c?.Contact?.Addresses?.ContactAddress)[0] ?? {};
  const phone = bestPhone(c);
  return {
    displayName: fullName(c) || "Customer",
    city: clean(addr.city, 60), state: clean(addr.state, 20),
    phoneLast4: phone ? phone.slice(-4) : "",
    hasCell: !!phone,
  };
}
const likeValue = (v: string) => encodeURIComponent(`~,%${v.replace(/[%|,]/g, " ").trim()}%`);
// Dec 17 2026 night fix: the first version asked Lightspeed for only
// limit=20 last-4 / name matches and swallowed every API error as an
// empty result. With many customers sharing a last-4 (or a common
// name), the right customer can fall past row 20 in Lightspeed's
// unspecified order, so search worked once and then said "No customer
// found" for the same person. Kiosk staff search has the same 20 cap;
// its exact-phone fallback instead pages limit=100 following
// @attributes.next. Gift search now does that too, with a much
// narrower phone pattern first, and never reports an API failure or a
// truncated scan as "no customer".
const phoneDigits = (v: unknown) => {
  const d = String(v ?? "").replace(/\D/g, "");
  if (d.length >= 11 && d.startsWith("1")) return d.slice(1, 11); // +1 / extension
  return d.length > 10 ? d.slice(0, 10) : d; // trailing extension digits
};
const normalizeName = (v: unknown) => String(v ?? "").toLowerCase()
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, " ").trim();
const searchableName = (c: any) =>
  normalizeName([c.firstName, c.lastName, c.company].filter(Boolean).join(" "));
const likePattern = (pattern: string) => encodeURIComponent(`~,${pattern}`);
function nextCustomerPage(d: any): string {
  const raw = d?.["@attributes"]?.next;
  if (typeof raw !== "string" || !raw.trim()) return "";
  // Lightspeed returns an absolute next URL; it may also arrive
  // relative or with &amp; separators. ls() prepends
  // /Account/{id}/ itself, so strip everything up to Customer.json
  // and hand ls() a bare relative path — never an absolute URL.
  const next = raw.trim().replace(/&amp;/g, "&");
  const i = next.indexOf("Customer.json");
  if (i < 0) return "";
  const path = next.slice(i);
  return path === "Customer.json" || path.startsWith("Customer.json?") ? path : "";
}
type CustomerFetch = { customers: any[]; pages: number; failures: number; truncated: boolean };
async function fetchCustomerPages(
  initialUrls: string[], maxPagesPerQuery: number,
  stopWhen: (customers: any[]) => boolean,
  includeArchived = false,
): Promise<CustomerFetch> {
  const byId = new Map<string, any>();
  let pages = 0, failures = 0, truncated = false;
  for (const initial of initialUrls) {
    let url = initial;
    const seenUrls = new Set<string>();
    for (let page = 0; page < maxPagesPerQuery && url; page++) {
      if (seenUrls.has(url)) { truncated = true; break; } // next-loop guard
      seenUrls.add(url);
      let d: any;
      try {
        d = await ls(url, {}, "gift-customer-search");
      } catch (e: any) {
        // One retry for rate-limit / server / timeout hiccups.
        const status = Number(e?.status ?? 0);
        if (status === 429 || status >= 500 || status === 0) {
          await new Promise((r) => setTimeout(r, 800));
          try { d = await ls(url, {}, "gift-customer-search-retry"); }
          catch (e2: any) { e = e2; }
        }
        if (!d) {
          failures++;
          // Log stage/status/field/page only — never the query value.
          const field = (url.split("?")[1] ?? "").split("&")
            .map((kv) => kv.split("=")[0])
            .find((k) => k.startsWith("Contact.") || k === "firstName" || k === "lastName" || k === "company") ?? "scan";
          console.error("gift-money search failed stage=" + (e?.stage ?? "unknown"),
            "status=" + (e?.status ?? "none"), "field=" + field, "page=" + page,
            "message=" + clean(e?.lsMessage ?? e?.message ?? "", 160));
          break;
        }
      }
      pages++;
      for (const c of asArray(d?.Customer))
        if (c.customerID && (includeArchived || notArchived(c)))
          byId.set(String(c.customerID), c);
      if (stopWhen([...byId.values()])) return { customers: [...byId.values()], pages, failures, truncated };
      url = nextCustomerPage(d);
      if (url && page === maxPagesPerQuery - 1) truncated = true;
    }
    if (stopWhen([...byId.values()])) break;
  }
  return { customers: [...byId.values()], pages, failures, truncated };
}

// Selection tokens: 120 minutes (Mike Dec 22 2026, was 30 — customers
// switching to their bank/Zelle app hit "search expired"). Token rows
// persist with customer_id/recipient, so an expired-but-UNUSED token
// can be auto-refreshed in place within a 24h grace window instead of
// dead-ending the customer. Used/missing/older tokens still fail with
// clear wording: no payment was taken, info on the page is saved.
const TOKEN_TTL_MS = 120 * 60_000;
const TOKEN_REFRESH_GRACE_MS = 24 * 3600_000;
const SEARCH_EXPIRED_MSG = "Your friend pick timed out — no payment was taken. " +
  "Please search for your friend again. Your amount and information are saved on this page.";
async function resolveSelectionToken(token: string): Promise<any | null> {
  if (!token) return null;
  const { data: sel, error } = await db.from("gift_search_tokens")
    .select("*").eq("token", token).maybeSingle();
  logDbError("search-token-lookup", error);
  if (!sel || sel.used_at) return null;
  const exp = new Date(sel.expires_at).getTime();
  if (exp >= Date.now()) return sel;
  if (Date.now() - exp > TOKEN_REFRESH_GRACE_MS) return null;
  const expires_at = new Date(Date.now() + TOKEN_TTL_MS).toISOString();
  const { data: refreshed } = await db.from("gift_search_tokens")
    .update({ expires_at }).eq("token", token).is("used_at", null)
    .select("*").maybeSingle();
  return refreshed ?? null;
}
async function mintSearchToken(c: any): Promise<string> {
  const token = crypto.randomUUID();
  const { error } = await db.from("gift_search_tokens").insert({
    token, customer_id: String(c.customerID), recipient_name: fullName(c),
    recipient_phone: bestPhone(c),
    expires_at: new Date(Date.now() + TOKEN_TTL_MS).toISOString(),
  });
  if (error) { logDbError("search-token-save", error); throw new Error(GENERIC); }
  return token;
}
async function searchCustomer(req: Request, b: any, ip: string) {
  if (await rateLimited(`gift-search:${ip}`, 30))
    return fail(req, "Too many searches. Please wait a little, or call Baby Central at 718-372-2229.", 429);
  const cell = digits(b.cell);
  const name = clean(b.name, 80);
  const base = `Customer.json?load_relations=["Contact"]&archived=false&limit=100&`;
  const unavailable = () => fail(req,
    "Customer search is not working right now. Please try again in a minute, or call Baby Central at 718-372-2229.", 502);
  let matches: any[] = [], kind = "", cap = 8;
  let fetched: CustomerFetch = { customers: [], pages: 0, failures: 0, truncated: false };
  if (cell.length === 10) {
    kind = "cell";
    const exact = (rows: any[]) => rows.filter((c) =>
      customerPhones(c).some((p: any) => phoneDigits(p.number) === cell));
    // Proven pattern only: broad last-4 contains, the exact syntax
    // that found customers before the Dec 17 night fix. A narrow
    // multi-% pattern (%AAA%EEE%LLLL%) was tried first and the live
    // search then returned 502: if Lightspeed rejects that pattern,
    // every field query fails. Exact 10-digit match is verified in
    // code, paginated limit=100 following @attributes.next.
    const urls = ["Contact.mobile", "Contact.phoneHome", "Contact.phoneWork"]
      .map((f) => `${base}${f}=${likePattern(`%${cell.slice(-4)}%`)}`);
    fetched = await fetchCustomerPages(urls, 5, (rows) => exact(rows).length >= 8);
    matches = exact(fetched.customers);
    if (!matches.length && (fetched.failures || fetched.truncated)) {
      // A failed/truncated field query must not poison the search:
      // fall back to the kiosk-proven unfiltered scan (limit=100,
      // follow next, exact digits in code) before giving up.
      console.error("gift-money search fallback scan failures=" + fetched.failures,
        "truncated=" + fetched.truncated, "candidates=" + fetched.customers.length);
      const scan = await fetchCustomerPages(
        [`Customer.json?load_relations=["Contact"]&archived=false&limit=100`],
        20, (rows) => exact(rows).length >= 8);
      matches = exact(scan.customers);
      fetched = {
        customers: scan.customers, pages: fetched.pages + scan.pages,
        failures: scan.failures, truncated: scan.truncated,
      };
    }
  } else if (normalizeName(name).split(/\s+/).filter((x) => x.length >= 2).length >= 2) {
    kind = "name";
    const tokens = normalizeName(name).split(/\s+/).filter((x) => x.length >= 2).slice(0, 3);
    const first = tokens[0], last = tokens[tokens.length - 1];
    const verified = (rows: any[]) => rows.filter((c) => {
      const n = searchableName(c);
      return tokens.every((t) => n.includes(t));
    });
    // Both name parts in one query (plus swapped, plus company) keeps
    // common first/last names from truncating at the page cap; every
    // typed part is still verified against first+last+company.
    const urls = [
      `${base}firstName=${likeValue(first)}&lastName=${likeValue(last)}`,
      `${base}firstName=${likeValue(last)}&lastName=${likeValue(first)}`,
      `${base}company=${likeValue(last)}`,
    ];
    cap = 20; // name search shows every same-name account (masked)
    fetched = await fetchCustomerPages(urls, 5, (rows) => verified(rows).length >= cap);
    matches = verified(fetched.customers);
    if (matches.length < cap) {
      // Dec 29 2026 (Mike, Ruthy Levy): an account can carry the whole
      // name in ONE field with the other field empty, e.g. firstName
      // "Ruthy Levy- PEER HATORAH TEACHER" and no lastName. The
      // firstName+lastName queries above can never fetch that account,
      // so it was missing while 3 other Ruthy Levys showed. Always
      // sweep each name part against each single field (first page of
      // 100 each, bounded) and merge; every typed part is still
      // verified against first+last+company, so no wrong account can
      // slip in. Sweep truncation/failures do not poison a true
      // no-match: the unavailable decision below stays based on the
      // combined queries, as before.
      const sweep = [...new Set([
        `${base}firstName=${likeValue(first)}`,
        `${base}lastName=${likeValue(last)}`,
        `${base}company=${likeValue(first)}`,
        `${base}company=${likeValue(last)}`,
        `${base}firstName=${likeValue(last)}`,
        `${base}lastName=${likeValue(first)}`,
      ])];
      const got = await fetchCustomerPages(sweep, 1,
        (rows) => verified(rows).length >= cap);
      const byId = new Map<string, any>();
      for (const c of [...fetched.customers, ...got.customers])
        if (c.customerID) byId.set(String(c.customerID), c);
      fetched = { customers: [...byId.values()],
        pages: fetched.pages + got.pages,
        failures: fetched.failures, truncated: fetched.truncated };
      matches = verified(fetched.customers);
      // Plain exact name first, then shortest (least extra wording).
      const exactName = tokens.join(" ");
      matches.sort((a, b) => {
        const na = searchableName(a), nb = searchableName(b);
        return (na === exactName ? 0 : 1) - (nb === exactName ? 0 : 1) ||
          na.length - nb.length;
      });
    }
  } else {
    return fail(req, "Enter the customer's 10-digit cell number. Or tap “Search by name instead” and enter first and last name.");
  }
  await audit("gift-search", `gift-search:${ip}`, {
    kind, results: Math.min(matches.length, cap),
    candidates: fetched.customers.length, pages: fetched.pages,
    failures: fetched.failures, truncated: fetched.truncated,
  });
  if (!matches.length && (fetched.failures || fetched.truncated)) return unavailable();
  matches = matches.slice(0, cap);
  const customers = [];
  for (const c of matches)
    customers.push({ ...maskedCustomer(c), selectionToken: await mintSearchToken(c) });
  return json(req, { ok: true, customers });
}


// ---------- customer balance lookup (TEST page, Mike Dec 20 2026) ----------
// Hidden balance-test.html only; live gift page has no entry yet.
// Exact 10-digit cell AND last name must both match one customer.
// Read-only: never creates a credit account. Lightspeed deposit
// balance is negative, so signed cents = -balance: positive is gift
// money available, negative is money the customer OWES the store
// (Mike Dec 20 2026: owed must say call the store or pay here).
async function readCreditSignedCents(customerId: string): Promise<number> {
  const cust = await ls(`Customer/${customerId}.json?load_relations=["CreditAccount"]`,
    {}, "balance-customer-read");
  const c = cust.Customer;
  if (!c || !notArchived(c)) throw new LsError("balance-customer-read", 404, "customer not found/archived");
  let id = clean(c.creditAccountID, 20);
  if (!id || id === "0") {
    const list = await ls(`CreditAccount.json?customerID=${encodeURIComponent(customerId)}&limit=10`,
      {}, "balance-credit-list").catch(() => null);
    const found = asArray(list?.CreditAccount).find((a: any) =>
      notArchived(a) && !isTrue(a.giftCard) && String(a.customerID) === customerId);
    if (found) id = String(found.creditAccountID);
  }
  if (!id || id === "0") return 0;
  const acct = await ls(`CreditAccount/${id}.json`, {}, "balance-credit-read");
  const a = acct.CreditAccount;
  if (!a || isTrue(a.giftCard)) throw new LsError("balance-credit-read", 0, "not a customer credit account");
  return Math.round(-(Number(a.balance) || 0) * 100);
}
// Core balance match shared by the public test page and the staff
// page (Mike Dec 21, 2026: balance check in staff back end only;
// public lookup stays test-only). Exact cell + last name, combined
// across duplicate/couple accounts (up to 8), read-only, gift-card
// accounts refused in readCreditSignedCents.
async function balanceLookupCore(cell: string, lastName: string) {
  const base = `Customer.json?load_relations=["Contact"]&archived=false&limit=100&`;
  const lastTokens = lastName.split(" ").filter(Boolean);
  const exact = (rows: any[]) => rows.filter((c) =>
    customerPhones(c).some((p: any) => phoneDigits(p.number) === cell) &&
    lastTokens.every((t) => searchableName(c).split(" ").includes(t)));
  const urls = ["Contact.mobile", "Contact.phoneHome", "Contact.phoneWork"]
    .map((f) => `${base}${f}=${likePattern(`%${cell.slice(-4)}%`)}`);
  let fetched = await fetchCustomerPages(urls, 5, (rows) => exact(rows).length >= 8);
  let matches = exact(fetched.customers);
  if (!matches.length) {
    // Phone may sit in another ContactPhone slot the three field
    // queries miss. Search by last name (last/first/company) and
    // still verify exact cell + last name in code.
    const byName = ["lastName", "firstName", "company"]
      .map((f) => `${base}${f}=${likeValue(lastTokens[lastTokens.length - 1])}`);
    const got = await fetchCustomerPages(byName, 5, (rows) => exact(rows).length >= 8);
    matches = exact(got.customers);
    fetched = { customers: got.customers, pages: fetched.pages + got.pages,
      failures: got.failures, truncated: got.truncated };
  }
  if (!matches.length && (fetched.failures || fetched.truncated)) {
    const scan = await fetchCustomerPages(
      [`Customer.json?load_relations=["Contact"]&archived=false&limit=100`],
      20, (rows) => exact(rows).length >= 8);
    matches = exact(scan.customers);
    fetched = { customers: scan.customers, pages: fetched.pages + scan.pages,
      failures: scan.failures, truncated: scan.truncated };
  }
  if (!matches.length && (fetched.failures || fetched.truncated))
    return { error: "unavailable" };
  if (!matches.length)
    return { error: "no_match" };
  // Couples/duplicates often share one cell + last name (e.g. two
  // Abadi accounts). Failing on ambiguity broke Mike's own test, so
  // show the combined gift money across the matched accounts.
  const customer = matches[0];
  let signedCents = 0;
  for (const m of matches.slice(0, 8))
    signedCents += await readCreditSignedCents(String(m.customerID));
  const balanceCents = Math.max(0, signedCents);
  const owedCents = Math.max(0, -signedCents);
  const masked = maskedCustomer(customer);
  return { displayName: masked.displayName,
    phoneLast4: masked.phoneLast4, balanceCents, balance: money(balanceCents),
    owedCents, owed: money(owedCents),
    accountCount: Math.min(matches.length, 8),
    status: owedCents > 0 ? "owed" : balanceCents > 0 ? "available" : "zero",
    asOf: new Date().toISOString() };
}
async function balanceLookup(req: Request, b: any, ip: string) {
  if (await rateLimited(`gift-balance:${ip}`, 10))
    return fail(req, "Too many balance checks. Please wait a little, or call Baby Central at 718-372-2229.", 429);
  const cell = digits(b.cell);
  const lastName = normalizeName(b.lastName);
  if (cell.length !== 10 || lastName.length < 2)
    return fail(req, "Enter your 10-digit cell number and your last name.");
  await audit("gift-balance-lookup", `gift-balance:${ip}`, { kind: "attempt" });
  const r: any = await balanceLookupCore(cell, lastName);
  if (r.error === "unavailable")
    return fail(req, "Balance check is not working right now. Please try again in a minute, or call Baby Central at 718-372-2229.", 502);
  if (r.error === "no_match")
    return fail(req, "We could not match that cell number and last name. Please check both, or call Baby Central at 718-372-2229.", 404);
  const { accountCount, ...rest } = r;
  return json(req, { ok: true, ...rest,
    ...(r.owedCents > 0 ? { message:
      `You owe ${money(r.owedCents)} to the store. Please call the store ` +
      `at 718-372-2229, or pay your balance here.` } : {}) });
}

// Carry a picked friend from the gift page into group gifting
// without searching again. The opaque selection token travels in the
// URL fragment (#sel=...), never the query string. Preview only
// validates + returns the masked display; group-create still consumes
// the single-use token.
async function selectionPreview(req: Request, b: any, ip: string) {
  if (await rateLimited(`gift-selection-preview:${ip}`, 60))
    return fail(req, GENERIC, 429);
  const sel = await resolveSelectionToken(clean(b.selectionToken, 80));
  if (!sel) return fail(req, SEARCH_EXPIRED_MSG, 410);
  const displayName = clean(sel.recipient_name, 160) || "Customer";
  const phone = digits(sel.recipient_phone);
  return json(req, { ok: true, customer: {
    displayName, phoneLast4: phone.length === 10 ? phone.slice(-4) : "",
    hasCell: phone.length === 10,
  }});
}

// ---------- Stripe Checkout ----------
async function stripe(path: string, params: Record<string, string>, idempotencyKey?: string) {
  const r = await fetchTimeout(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: new URLSearchParams(params),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error("gift-money stripe", path, r.status, clean(body?.error?.message, 200));
    throw new Error(GENERIC);
  }
  return body;
}
const publicCode = () =>
  "GM-" + [...crypto.getRandomValues(new Uint8Array(4))]
    .map((x) => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[x % 31]).join("").slice(0, 6);

const MANUAL_METHODS = ["venmo", "zelle"];
const manualPaymentCents = (method: string, amountCents: number) =>
  method === "venmo" ? amountCents + Math.round(amountCents * 0.019) + 10 : amountCents;
const methodLabel = (method: string) =>
  method === "venmo" ? "Venmo" : method === "zelle" ? "Zelle"
  : method === "group" ? "Group gift (card/Venmo/Zelle chips)" : "Card / Stripe";

// Velocity guard: cap PAID gift money per recipient per rolling 24h.
// Only money actually received counts (paid_at set: card webhook or
// staff-confirmed Venmo/Zelle). Unpaid manual_pending / pending_payment /
// expired / refund-flagged orders never count, so testing and unconfirmed
// claims cannot block a real customer. Cap is high ($10,000/day) so a
// normal shower day or a $1,000 group goal is never blocked; it only
// stops runaway/fraud volume. Group creation counts its goal against
// the same cap even though no money has arrived yet.
const RECIPIENT_DAILY_CAP_CENTS = 1000000; // $10,000 per recipient / 24h paid
async function recipientVelocityExceeded(customerId: any, addCents: number): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { data: recent } = await db.from("gift_money_orders")
    .select("amount_cents,status").eq("recipient_customer_id", customerId)
    .gte("paid_at", since).in("status", ["paid", "fulfilling", "fulfilled", "needs_staff"]);
  const recentTotal = (recent ?? []).reduce((s: number, r: any) => s + r.amount_cents, 0);
  return recentTotal + addCents > RECIPIENT_DAILY_CAP_CENTS;
}

// Shared validation + order insert for Stripe and manual Venmo/Zelle.
// Manual orders start pending_payment and NEVER fulfil until the
// buyer claims payment AND staff confirms seeing it.
async function createOrder(req: Request, b: any, ip: string, method: string) {
  const buyerName = clean(b.buyerName, 100);
  const buyerPhone = digits(b.buyerPhone);
  const buyerEmail = clean(b.buyerEmail, 200);
  const fromName = clean(b.fromName, 80) || buyerName;
  const message = cleanMessage(b.message, 240);
  const amountCents = Math.round(Number(b.amountCents) || 0);
  if (!buyerName || buyerPhone.length !== 10)
    return fail(req, "Please enter your name and your 10-digit cell number.");
  if (buyerEmail && !isEmail(buyerEmail))
    return fail(req, "Please check your email, or leave it blank.");
  if (!fromName) return fail(req, "Please enter who this gift is from.");
  if (amountCents < MIN_CENTS || amountCents > MAX_CENTS)
    return fail(req, `Please choose an amount from ${money(MIN_CENTS)} to ${money(MAX_CENTS)}. For more, call Baby Central at 718-372-2229.`);
  if (b.confirmRecipient !== true)
    return fail(req, "Please check the box that this is the right customer.");
  // Pay-method switch (Mike Dec 22 2026): buyer already created an
  // UNPAID order (e.g. tapped Continue with Venmo), went Back and
  // picked Zelle/card. The search token is already consumed, so
  // supersede that unpaid order instead of dead-ending. Same buyer
  // cell + still pending_payment only; a claimed/paid order can
  // never be replaced (no double gift).
  const replaceCode = clean(b.replaceCode, 20).toUpperCase();
  let replaceOrder: any = null;
  if (/^GM-[A-Z0-9]{4,6}$/.test(replaceCode)) {
    const { data: old } = await db.from("gift_money_orders").select("*")
      .eq("public_code", replaceCode).maybeSingle();
    if (old && old.buyer_phone === buyerPhone && !old.checkout_id) {
      if (old.status !== "pending_payment")
        return fail(req, "That gift is already started. Please call Baby Central at 718-372-2229 and we will help.", 409);
      replaceOrder = old;
    }
  }
  if (!replaceOrder) {
    const [rlIp, rlPhone] = await Promise.all([
      rateLimited(`gift-checkout:${ip}`, 10), rateLimited(`gift-checkout:${buyerPhone}`, 5)]);
    if (rlIp || rlPhone) return fail(req, "Too many tries. Please wait a little, or call the store.", 429);
  }

  // Consume the single-use selection token (not needed on replace:
  // recipient comes from the unpaid order being superseded).
  const token = clean(b.selectionToken, 80);
  const sel = replaceOrder
    ? { customer_id: replaceOrder.recipient_customer_id,
        recipient_name: replaceOrder.recipient_name,
        recipient_phone: replaceOrder.recipient_phone }
    : await resolveSelectionToken(token);
  if (!sel) return fail(req, SEARCH_EXPIRED_MSG, 410);
  // Recipient cell: Lightspeed cell wins; buyer may supply one only
  // when none is on file (money still goes to the account either way).
  let recipientPhone = digits(sel.recipient_phone);
  let phoneSource = "lightspeed";
  if (recipientPhone.length !== 10) {
    recipientPhone = digits(b.recipientCell);
    phoneSource = "buyer";
    if (recipientPhone.length !== 10)
      return fail(req, "We do not have a cell number for this customer. Please enter their cell number so we can text them.");
  }
  if (await recipientVelocityExceeded(sel.customer_id, amountCents))
    return fail(req, "This customer has received a lot of gift certificates today. Please call Baby Central at 718-372-2229 and we will help.", 429);

  const code = publicCode();
  const paymentAmountCents = manualPaymentCents(method, amountCents);
  const { data: order, error: insErr } = await db.from("gift_money_orders").insert({
    public_code: code, recipient_customer_id: sel.customer_id,
    recipient_name: sel.recipient_name, recipient_phone: recipientPhone,
    recipient_phone_source: phoneSource, buyer_name: buyerName,
    buyer_phone: buyerPhone, buyer_email: buyerEmail || null,
    from_name: fromName, message, amount_cents: amountCents,
    payment_method: method, payment_amount_cents: paymentAmountCents,
    fee_cents: paymentAmountCents - amountCents,
    entered_ip: enteredIp(ip),
  }).select("*").single();
  if (insErr || !order) { logDbError("order-insert", insErr); return fail(req, GENERIC, 500); }
  if (replaceOrder) {
    // Supersede the old unpaid order so staff never see two live
    // orders for one gift. Conditional: if it got claimed/paid in
    // the meantime, leave it and flag the new one for staff.
    const { data: killed } = await db.from("gift_money_orders")
      .update({ status: "expired", updated_at: new Date().toISOString(),
        error: `Superseded by ${code} (buyer switched payment method)` })
      .eq("id", replaceOrder.id).eq("status", "pending_payment")
      .select("id").maybeSingle();
    await audit("gift-pay-switch", `gift:${code}`,
      { from: replaceOrder.payment_method, to: method, replaced: replaceCode,
        superseded: !!killed });
  } else {
    await db.from("gift_search_tokens").update({ used_at: new Date().toISOString() }).eq("token", token);
  }
  return { order, sel, code, amountCents, fromName, buyerName, buyerEmail, buyerPhone };
}

async function createManual(req: Request, b: any, ip: string) {
  const method = clean(b.paymentMethod, 20).toLowerCase();
  if (!MANUAL_METHODS.includes(method)) return fail(req, GENERIC, 400);
  const made: any = await createOrder(req, b, ip, method);
  if (made instanceof Response) return made;
  await audit("gift-manual-created", `gift:${made.code}`,
    { method, amountCents: made.amountCents, paymentAmountCents: made.order.payment_amount_cents });
  return json(req, { ok: true, code: made.code, status: "pending_payment",
    paymentMethod: method, amount: money(made.amountCents),
    paymentAmount: money(made.order.payment_amount_cents),
    fee: money(made.order.fee_cents || 0) });
}

// Buyer taps "I Paid — Send to Store". Code + buyer cell must match;
// this only moves the gift to the staff pending queue, no money yet.
async function manualClaim(req: Request, b: any, ip: string) {
  if (await rateLimited(`gift-manual-claim:${ip}`, 20)) return fail(req, GENERIC, 429);
  const code = clean(b.code, 20).toUpperCase();
  const buyerPhone = digits(b.buyerPhone);
  if (!/^GM-[A-Z0-9]{4,6}$/.test(code) || buyerPhone.length !== 10) return fail(req, GENERIC, 400);
  const { data: order } = await db.from("gift_money_orders").select("*")
    .eq("public_code", code).maybeSingle();
  if (!order || order.buyer_phone !== buyerPhone || !MANUAL_METHODS.includes(order.payment_method))
    return fail(req, "Gift not found.", 404);
  if (order.status === "manual_pending")
    return json(req, { ok: true, code, status: "manual_pending", already: true });
  if (order.status !== "pending_payment")
    return fail(req, `This gift is already ${order.status}. Please call the store.`);
  const { data: claimed } = await db.from("gift_money_orders").update({
    status: "manual_pending", manual_claimed_at: new Date().toISOString(),
    // Archived test/unpaid order: buyer says they paid, so it must
    // come back into the staff queue -- money never stays hidden.
    archived_at: null, archived_by: null,
    updated_at: new Date().toISOString(),
  }).eq("id", order.id).eq("status", "pending_payment").select("*").maybeSingle();
  if (!claimed) return fail(req, "Please try again, or call the store.", 409);
  await audit("gift-manual-claimed", `gift:${code}`, { method: claimed.payment_method });
  await emailStaff(claimed,
    `PENDING — CHECK ${methodLabel(claimed.payment_method).toUpperCase()} before adding money`);
  await emailManualAck({ to: claimed.buyer_email, name: claimed.buyer_name,
    code, method: claimed.payment_method, giftCents: claimed.amount_cents,
    paymentCents: claimed.payment_amount_cents ?? claimed.amount_cents,
    recipientName: claimed.recipient_name, group: false });
  return json(req, { ok: true, code, status: "manual_pending",
    paymentMethod: claimed.payment_method, amount: money(claimed.amount_cents),
    paymentAmount: money(claimed.payment_amount_cents ?? claimed.amount_cents) });
}

// Dec 21 2026 (Mike): copy the buyer's name into Stripe so they do
// not retype it. Hosted Checkout has no direct name-prefill field;
// attaching a Stripe Customer with name/phone (and email when the
// buyer gave one) is the supported route. Best-effort only: if the
// restricted key cannot write Customers, checkout proceeds exactly
// as before. NOTE: Stripe hosted Checkout always asks for an email
// when none is on file — there is no parameter to turn that off.
async function stripeCustomer(name: string, phone: string, email: string,
    idempotencyKey: string): Promise<string> {
  try {
    const cust = await stripe("customers", {
      name: clean(name, 100),
      ...(phone ? { phone: `+1${phone}` } : {}),
      ...(email ? { email } : {}),
      description: "Baby Central gift certificate buyer",
    }, idempotencyKey);
    return clean(cust?.id, 80);
  } catch (e) {
    console.log("stripe-customer-create failed, continuing without", String(e).slice(0, 200));
    return "";
  }
}

async function createCheckout(req: Request, b: any, ip: string) {
  if (!STRIPE_SECRET_KEY) return fail(req, GENERIC, 500);
  const made: any = await createOrder(req, b, ip, "stripe");
  if (made instanceof Response) return made;
  const { order, sel, code, amountCents, fromName, buyerName, buyerEmail, buyerPhone } = made;
  const stripeCustomerId = await stripeCustomer(
    buyerName, buyerPhone, buyerEmail, `gift-customer-${order.id}`);

  const session = await stripe("checkout/sessions", {
    mode: "payment",
    "payment_method_types[0]": "card",
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(amountCents),
    "line_items[0][price_data][product_data][name]":
      `Baby Central gift certificate for ${clean(sel.recipient_name.split(" ")[0], 40)}`,
    "line_items[0][price_data][product_data][description]":
      `From ${fromName}. Added to the customer's Baby Central account. No expiration date.`,
    success_url: `${giftPageUrl(req)}?paid=${code}`,
    cancel_url: `${giftPageUrl(req)}?cancelled=${code}`,
    client_reference_id: order.id,
    "metadata[order_id]": order.id,
    "metadata[public_code]": code,
    "payment_intent_data[metadata][order_id]": order.id,
    "payment_intent_data[description]": `Baby Central gift certificate ${code} from ${fromName}`,
    ...(stripeCustomerId
      ? { customer: stripeCustomerId, "customer_update[name]": "auto",
          "customer_update[address]": "auto" }
      : (buyerEmail ? { customer_email: buyerEmail } : {})),
    expires_at: String(Math.floor(Date.now() / 1000) + 60 * 60),
  }, `gift-checkout-${order.id}`);
  await db.from("gift_money_orders").update({
    stripe_session_id: session.id, updated_at: new Date().toISOString(),
  }).eq("id", order.id);
  await Promise.all([
    audit("gift-checkout-created", `gift-checkout:${ip}`, { code, amountCents }),
    audit("gift-checkout-created", `gift-checkout:${buyerPhone}`, { code })]);
  return json(req, { ok: true, checkoutUrl: session.url, code });
}

// ---------- embedded card pay + multi-gift pay-once (Dec 21 2026) ----------
// Mike: card fields ON gift.mystrollers.com, NO email required (hosted
// Checkout forces email). One PaymentIntent per single gift, or ONE
// PaymentIntent for the total of a multi-gift checkout. Webhook
// payment_intent.succeeded fulfils through the same fulfilOrder path.
// Hosted Checkout stays working until Mike approves cutover; its
// PaymentIntents also fire payment_intent.succeeded, so the PI webhook
// skips any order that has a stripe_session_id (hosted path owns it).
const CARD_UNAVAILABLE =
  "Card pay is not available right now. Please try Venmo or Zelle, " +
  "or call Baby Central at 718-372-2229.";

async function makePaymentIntent(opts: {
  amountCents: number; description: string; idempotencyKey: string;
  metadata: Record<string, string>; buyerName: string;
  buyerPhone: string; buyerEmail: string; customerKey: string;
}): Promise<any> {
  const customerId = await stripeCustomer(
    opts.buyerName, opts.buyerPhone, opts.buyerEmail, opts.customerKey);
  const params: Record<string, string> = {
    amount: String(opts.amountCents), currency: "usd",
    "automatic_payment_methods[enabled]": "true",
    "automatic_payment_methods[allow_redirects]": "never",
    description: opts.description,
    ...(customerId ? { customer: customerId } : {}),
    // Receipt email ONLY when the buyer gave one. Never required.
    ...(opts.buyerEmail ? { receipt_email: opts.buyerEmail } : {}),
  };
  for (const [k, v] of Object.entries(opts.metadata))
    params[`metadata[${k}]`] = v;
  return await stripe("payment_intents", params, opts.idempotencyKey);
}

async function createPaymentIntent(req: Request, b: any, ip: string) {
  if (!STRIPE_SECRET_KEY || !STRIPE_PUBLISHABLE_KEY)
    return fail(req, CARD_UNAVAILABLE, 503);
  const made: any = await createOrder(req, b, ip, "stripe");
  if (made instanceof Response) return made;
  const { order, code, amountCents, fromName, buyerName, buyerEmail, buyerPhone } = made;
  try {
    const intent = await makePaymentIntent({
      amountCents, buyerName, buyerPhone, buyerEmail,
      description: `Baby Central gift certificate ${code} from ${fromName}`,
      idempotencyKey: `gift-pi-${order.id}`, customerKey: `gift-customer-${order.id}`,
      metadata: { order_id: order.id, public_code: code },
    });
    await db.from("gift_money_orders").update({
      stripe_payment_intent: clean(intent.id, 120),
      updated_at: new Date().toISOString(),
    }).eq("id", order.id);
    await audit("gift-pi-created", `gift:${code}`, { amountCents });
    return json(req, { ok: true, code, amount: money(amountCents),
      clientSecret: intent.client_secret,
      publishableKey: STRIPE_PUBLISHABLE_KEY });
  } catch (e) {
    // e.g. restricted key lacks PaymentIntents write permission.
    console.error("gift-money payment_intent create failed", code, String(e).slice(0, 200));
    await audit("gift-pi-failed", `gift:${code}`, { amountCents });
    await db.from("gift_money_orders").update({
      error: "Card pay could not start (Stripe PaymentIntent failed). " +
        "Check the restricted key has PaymentIntents write permission.",
      updated_at: new Date().toISOString(),
    }).eq("id", order.id);
    return fail(req, CARD_UNAVAILABLE, 502);
  }
}

// ----- multi-gift: many single gifts, pay ONCE (Mike Dec 20/21) -----
// Never mixed with a group gift: this path has no group concept, and
// the group path cannot add other people. Max 10 gifts, each
// $10-$1,000, velocity cap per recipient (same-friend gifts summed).
const MAX_MULTI_GIFTS = 10;
const checkoutCode = () =>
  "GC-" + [...crypto.getRandomValues(new Uint8Array(4))]
    .map((x) => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[x % 31]).join("").slice(0, 6);

async function createMultiCheckout(req: Request, b: any, ip: string) {
  const method = clean(b.paymentMethod, 20).toLowerCase();
  if (!["card", "venmo", "zelle"].includes(method)) return fail(req, GENERIC, 400);
  if (method === "card" && (!STRIPE_SECRET_KEY || !STRIPE_PUBLISHABLE_KEY))
    return fail(req, CARD_UNAVAILABLE, 503);
  const buyerName = clean(b.buyerName, 100);
  const buyerPhone = digits(b.buyerPhone);
  const buyerEmail = clean(b.buyerEmail, 200);
  if (!buyerName || buyerPhone.length !== 10)
    return fail(req, "Please enter your name and your 10-digit cell number.");
  if (buyerEmail && !isEmail(buyerEmail))
    return fail(req, "Please check your email, or leave it blank.");
  const gifts = Array.isArray(b.gifts) ? b.gifts : [];
  if (gifts.length < 1 || gifts.length > MAX_MULTI_GIFTS)
    return fail(req, `Please add between 1 and ${MAX_MULTI_GIFTS} gifts.`);
  // Pay-method switch for a multi checkout (Mike Dec 22 2026): same
  // rule as single — supersede the UNPAID checkout, recipients come
  // from its orders, consumed tokens are not needed again.
  const replaceCode = clean(b.replaceCode, 20).toUpperCase();
  let replaceCheckout: any = null, replaceOrders: any[] = [];
  if (/^GC-[A-Z0-9]{4,6}$/.test(replaceCode)) {
    const { data: old } = await db.from("gift_checkouts").select("*")
      .eq("public_code", replaceCode).maybeSingle();
    if (old && old.buyer_phone === buyerPhone) {
      if (old.status !== "pending_payment")
        return fail(req, "That gift is already started. Please call Baby Central at 718-372-2229 and we will help.", 409);
      const { data: olds } = await db.from("gift_money_orders").select("*")
        .eq("checkout_id", old.id).order("created_at");
      if ((olds ?? []).length === gifts.length) {
        replaceCheckout = old; replaceOrders = olds ?? [];
      }
    }
  }
  if (!replaceCheckout) {
    const [rlIp, rlPhone] = await Promise.all([
      rateLimited(`gift-checkout:${ip}`, 10), rateLimited(`gift-checkout:${buyerPhone}`, 5)]);
    if (rlIp || rlPhone) return fail(req, "Too many tries. Please wait a little, or call the store.", 429);
  }

  // Validate every gift + token BEFORE creating anything, so a bad
  // gift never leaves a half-built checkout. Tokens are single-use
  // and consumed only after all checks pass.
  const rows: any[] = [];
  const perRecipient = new Map<string, number>();
  let giftIndex = 0;
  for (const g of gifts) {
    const replaceRow = replaceCheckout ? replaceOrders[giftIndex++] : null;
    const amountCents = Math.round(Number(g?.amountCents) || 0);
    const fromName = clean(g?.fromName, 80) || buyerName;
    if (amountCents < MIN_CENTS || amountCents > MAX_CENTS)
      return fail(req, `Each gift must be from ${money(MIN_CENTS)} to ${money(MAX_CENTS)}. For more, call Baby Central at 718-372-2229.`);
    if (g?.confirmRecipient !== true)
      return fail(req, "Please check the box that these are the right customers.");
    const token = clean(g?.selectionToken, 80);
    const sel = replaceRow
      ? { customer_id: replaceRow.recipient_customer_id,
          recipient_name: replaceRow.recipient_name,
          recipient_phone: replaceRow.recipient_phone }
      : await resolveSelectionToken(token);
    if (!sel) return fail(req, SEARCH_EXPIRED_MSG, 410);
    let recipientPhone = digits(sel.recipient_phone);
    let phoneSource = "lightspeed";
    if (recipientPhone.length !== 10) {
      recipientPhone = digits(g?.recipientCell); phoneSource = "buyer";
      if (recipientPhone.length !== 10)
        return fail(req, "We do not have a cell number for one customer. Please enter their cell number so we can text them.");
    }
    perRecipient.set(sel.customer_id,
      (perRecipient.get(sel.customer_id) ?? 0) + amountCents);
    rows.push({ sel, token, amountCents, fromName,
      message: cleanMessage(g?.message, 240), recipientPhone, phoneSource });
  }
  for (const [customerId, sum] of perRecipient)
    if (await recipientVelocityExceeded(customerId, sum))
      return fail(req, "One customer has received a lot of gift certificates today. Please call Baby Central at 718-372-2229 and we will help.", 429);

  const totalCents = rows.reduce((s2, r) => s2 + r.amountCents, 0);
  const payMethod = method === "card" ? "stripe" : method;
  const paymentAmountCents = manualPaymentCents(payMethod, totalCents);
  const code = checkoutCode();
  const { data: checkout, error: coErr } = await db.from("gift_checkouts").insert({
    public_code: code, buyer_name: buyerName, buyer_phone: buyerPhone,
    buyer_email: buyerEmail || null, total_cents: totalCents,
    payment_amount_cents: paymentAmountCents,
    fee_cents: paymentAmountCents - totalCents, payment_method: payMethod,
    entered_ip: enteredIp(ip),
  }).select("*").single();
  if (coErr || !checkout) { logDbError("checkout-insert", coErr); return fail(req, GENERIC, 500); }

  const orders: any[] = [];
  for (const r of rows) {
    const { data: order, error: insErr } = await db.from("gift_money_orders").insert({
      public_code: publicCode(), recipient_customer_id: r.sel.customer_id,
      recipient_name: r.sel.recipient_name, recipient_phone: r.recipientPhone,
      recipient_phone_source: r.phoneSource, buyer_name: buyerName,
      buyer_phone: buyerPhone, buyer_email: buyerEmail || null,
      from_name: r.fromName, message: r.message, amount_cents: r.amountCents,
      payment_method: payMethod, payment_amount_cents: r.amountCents, fee_cents: 0,
      checkout_id: checkout.id, checkout_code: code,
      entered_ip: enteredIp(ip),
    }).select("*").single();
    if (insErr || !order) { logDbError("multi-order-insert", insErr); return fail(req, GENERIC, 500); }
    if (!replaceCheckout)
      await db.from("gift_search_tokens")
        .update({ used_at: new Date().toISOString() }).eq("token", r.token);
    orders.push(order);
  }
  if (replaceCheckout) {
    await db.from("gift_checkouts")
      .update({ status: "expired", updated_at: new Date().toISOString() })
      .eq("id", replaceCheckout.id).eq("status", "pending_payment");
    await db.from("gift_money_orders")
      .update({ status: "expired", updated_at: new Date().toISOString(),
        error: `Superseded by ${code} (buyer switched payment method)` })
      .eq("checkout_id", replaceCheckout.id).eq("status", "pending_payment");
    await audit("gift-pay-switch", `gift:${code}`,
      { from: replaceCheckout.payment_method, to: payMethod,
        replaced: replaceCode, multi: true });
  }
  await audit("gift-multi-created", `gift:${code}`,
    { method: payMethod, gifts: orders.length, totalCents });

  if (method !== "card")
    return json(req, { ok: true, code, status: "pending_payment",
      paymentMethod: method, amount: money(totalCents),
      paymentAmount: money(paymentAmountCents),
      fee: money(paymentAmountCents - totalCents),
      gifts: orders.map((o) => ({ code: o.public_code,
        recipientFirstName: clean(o.recipient_name, 80).split(" ")[0],
        amount: money(o.amount_cents) })) });

  try {
    const intent = await makePaymentIntent({
      amountCents: totalCents, buyerName, buyerPhone, buyerEmail,
      description: `Baby Central gift certificates ${code} (${orders.length} gifts) from ${buyerName}`,
      idempotencyKey: `gift-multi-pi-${checkout.id}`,
      customerKey: `gift-multi-customer-${checkout.id}`,
      metadata: { checkout_id: checkout.id, public_code: code,
        gift_codes: orders.map((o) => o.public_code).join(",").slice(0, 480) },
    });
    await db.from("gift_checkouts").update({
      stripe_payment_intent: clean(intent.id, 120),
      updated_at: new Date().toISOString(),
    }).eq("id", checkout.id);
    await db.from("gift_money_orders").update({
      stripe_payment_intent: clean(intent.id, 120),
      updated_at: new Date().toISOString(),
    }).eq("checkout_id", checkout.id);
    return json(req, { ok: true, code, amount: money(totalCents),
      clientSecret: intent.client_secret,
      publishableKey: STRIPE_PUBLISHABLE_KEY,
      gifts: orders.map((o) => ({ code: o.public_code,
        recipientFirstName: clean(o.recipient_name, 80).split(" ")[0],
        amount: money(o.amount_cents) })) });
  } catch (e) {
    console.error("gift-money multi payment_intent failed", code, String(e).slice(0, 200));
    await audit("gift-multi-pi-failed", `gift:${code}`, { totalCents });
    return fail(req, CARD_UNAVAILABLE, 502);
  }
}

// Buyer taps "I Paid" for a Venmo/Zelle multi checkout: whole
// checkout goes to the staff pending queue, no money added yet.
async function multiClaim(req: Request, b: any, ip: string) {
  if (await rateLimited(`gift-manual-claim:${ip}`, 20)) return fail(req, GENERIC, 429);
  const code = clean(b.code, 20).toUpperCase();
  const buyerPhone = digits(b.buyerPhone);
  if (!/^GC-[A-Z0-9]{4,6}$/.test(code) || buyerPhone.length !== 10)
    return fail(req, GENERIC, 400);
  const { data: checkout } = await db.from("gift_checkouts").select("*")
    .eq("public_code", code).maybeSingle();
  if (!checkout || checkout.buyer_phone !== buyerPhone ||
      !MANUAL_METHODS.includes(checkout.payment_method))
    return fail(req, "Gift not found.", 404);
  if (checkout.status === "manual_pending")
    return json(req, { ok: true, code, status: "manual_pending", already: true });
  if (checkout.status !== "pending_payment")
    return fail(req, `This gift is already ${checkout.status}. Please call the store.`);
  const { data: claimed } = await db.from("gift_checkouts").update({
    status: "manual_pending", manual_claimed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq("id", checkout.id).eq("status", "pending_payment").select("*").maybeSingle();
  if (!claimed) return fail(req, "Please try again, or call the store.", 409);
  await db.from("gift_money_orders").update({
    status: "manual_pending", manual_claimed_at: new Date().toISOString(),
    archived_at: null, archived_by: null,
    updated_at: new Date().toISOString(),
  }).eq("checkout_id", checkout.id).eq("status", "pending_payment");
  await audit("gift-multi-claimed", `gift:${code}`, { method: claimed.payment_method });
  const { data: orders } = await db.from("gift_money_orders").select("*")
    .eq("checkout_id", checkout.id).order("created_at");
  await emailMultiStaff(claimed, orders ?? [],
    `PENDING — CHECK ${methodLabel(claimed.payment_method).toUpperCase()} before adding money`);
  await emailManualAck({ to: claimed.buyer_email, name: claimed.buyer_name,
    code, method: claimed.payment_method, giftCents: claimed.total_cents,
    paymentCents: claimed.payment_amount_cents ?? claimed.total_cents,
    recipientName: (orders ?? []).map((o: any) => o.recipient_name).join(", "),
    group: false });
  return json(req, { ok: true, code, status: "manual_pending",
    paymentMethod: claimed.payment_method, amount: money(claimed.total_cents),
    paymentAmount: money(claimed.payment_amount_cents ?? claimed.total_cents) });
}

async function multiStatus(req: Request, b: any, ip: string) {
  if (await rateLimited(`gift-status:${ip}`, 60)) return fail(req, GENERIC, 429);
  const code = clean(b.code, 20).toUpperCase();
  if (!/^GC-[A-Z0-9]{4,6}$/.test(code)) return fail(req, GENERIC, 400);
  const { data: checkout } = await db.from("gift_checkouts").select("*")
    .eq("public_code", code).maybeSingle();
  if (!checkout) return fail(req, "Gift not found.", 404);
  const { data: orders } = await db.from("gift_money_orders").select("*")
    .eq("checkout_id", checkout.id).order("created_at");
  return json(req, { ok: true, code, status: checkout.status,
    amount: money(checkout.total_cents),
    paymentMethod: checkout.payment_method,
    gifts: (orders ?? []).map((o: any) => ({ code: o.public_code,
      status: o.status, amount: money(o.amount_cents),
      recipientFirstName: clean(o.recipient_name, 80).split(" ")[0],
      textSent: o.text_status === "sent" || o.text_status === "manual_sent" })) });
}

// One combined staff email + one combined buyer receipt per checkout.
async function emailMultiStaff(checkout: any, orders: any[], headline: string) {
  if (!RESEND_API_KEY || !GIFT_NOTIFY_EMAILS.length) return;
  const marker = `${headline}:${checkout.public_code}`;
  const { data: prior } = await db.from("kiosk_audit").select("id")
    .eq("event", "gift-staff-email").eq("rate_key", `gift-email:${marker}`).limit(1);
  if (prior?.length) return;
  const lines = orders.map((o) =>
    `${o.public_code} — ${money(o.amount_cents)} to ${o.recipient_name} ` +
    `(${o.recipient_phone}) from ${o.from_name} — ${o.status}` +
    (o.error ? ` — ${o.error}` : ""));
  const ok = await sendResend({
    from: GIFT_EMAIL_FROM, to: GIFT_NOTIFY_EMAILS,
    subject: `Gift certificates ${money(checkout.total_cents)} (${orders.length} gifts, ${checkout.public_code}) — ${headline}`,
    text: [headline, "",
      `Checkout ${checkout.public_code} — total ${money(checkout.total_cents)}` +
      ((checkout.fee_cents ?? 0) > 0 ? ` + ${money(checkout.fee_cents)} Venmo fees = ${money(checkout.payment_amount_cents)} to check` : ""),
      `Paid by ${methodLabel(checkout.payment_method)}`,
      `Buyer ${checkout.buyer_name} ${checkout.buyer_phone}`, "",
      ...lines, "", `Staff page: ${TEMP_GIFT_PAGE_URL}staff.html`].join("\n"),
    html: `<h2>${escHtml(headline)}</h2><p>Checkout ${escHtml(checkout.public_code)} — ` +
      `${escHtml(money(checkout.total_cents))} total, ${orders.length} gifts, ` +
      `paid by ${escHtml(methodLabel(checkout.payment_method))}. ` +
      `Buyer ${escHtml(checkout.buyer_name)} ${escHtml(checkout.buyer_phone)}.</p>` +
      `<table>${orders.map((o) => `<tr><td><b>${escHtml(o.public_code)}</b></td>` +
        `<td>${escHtml(money(o.amount_cents))} to ${escHtml(o.recipient_name)}</td>` +
        `<td>${escHtml(o.status)}${o.error ? " — " + escHtml(o.error) : ""}</td></tr>`).join("")}</table>` +
      `<p>Staff page: ${TEMP_GIFT_PAGE_URL}staff.html</p>`,
  });
  if (ok) await audit("gift-staff-email", `gift-email:${marker}`,
    { to: GIFT_NOTIFY_EMAILS.length });
}

async function emailMultiReceipt(checkout: any, orders: any[]) {
  const to = clean(checkout.buyer_email, 200);
  if (!RESEND_API_KEY || !to || !isEmail(to)) return;
  const marker = `gift-receipt:${checkout.public_code}`;
  const { data: prior } = await db.from("kiosk_audit").select("id")
    .eq("event", "gift-buyer-receipt").eq("rate_key", marker).limit(1);
  if (prior?.length) return;
  const lines = orders.map((o) =>
    `${money(o.amount_cents)} for ${recipientDisplay(o.recipient_name)} (${o.public_code})`);
  const ok = await sendResend({
    from: GIFT_EMAIL_FROM, to: [to],
    reply_to: "support@mystrollers.com",
    subject: `Baby Central gift certificate receipt — ${money(checkout.total_cents)} (${checkout.public_code})`,
    text: [`Hi ${clean(checkout.buyer_name, 80).split(" ")[0]},`, "",
      "Thank you. Your Baby Central gift certificate payment is confirmed.",
      ...lines,
      ...((checkout.fee_cents ?? 0) > 0 ? [`Venmo fees ${money(checkout.fee_cents)}`] : []),
      `Total paid ${money(checkout.payment_amount_cents ?? checkout.total_cents)} by ${methodLabel(checkout.payment_method)}`,
      "", "Questions? Call Baby Central at 718-372-2229.",
      "Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223"].join("\n"),
    html: `<h2>Thank you!</h2><p>Your Baby Central gift certificate payment is confirmed.</p>` +
      `<table>${orders.map((o) => `<tr><td><b>${escHtml(money(o.amount_cents))}</b></td>` +
        `<td>for ${escHtml(recipientDisplay(o.recipient_name))} (${escHtml(o.public_code)})</td></tr>`).join("")}` +
      ((checkout.fee_cents ?? 0) > 0
        ? `<tr><td><b>${escHtml(money(checkout.fee_cents))}</b></td><td>Venmo fees</td></tr>` : "") +
      `<tr><td><b>${escHtml(money(checkout.payment_amount_cents ?? checkout.total_cents))}</b></td>` +
      `<td>Total paid by ${escHtml(methodLabel(checkout.payment_method))}</td></tr></table>` +
      `<p>Questions? Call Baby Central at 718-372-2229.</p>`,
  });
  if (ok) await audit("gift-buyer-receipt", marker,
    { kind: "multi", giftCents: checkout.total_cents });
}

// Mark a multi checkout paid once, then fulfil each gift on its own.
// A failed deposit leaves only that gift Needs staff (Retry per gift).
async function completeMultiCheckout(checkout: any, pi: string, staffName?: string) {
  const { data: claimed } = await db.from("gift_checkouts").update({
    status: "paid", paid_at: new Date().toISOString(),
    ...(pi ? { stripe_payment_intent: clean(pi, 120) } : {}),
    ...(staffName ? { manual_confirmed_at: new Date().toISOString(),
      manual_confirmed_by: staffName } : {}),
    updated_at: new Date().toISOString(),
  }).eq("id", checkout.id).in("status", ["pending_payment", "manual_pending"])
    .select("*").maybeSingle();
  if (!claimed) return false; // already completed by webhook/staff
  await db.from("gift_money_orders").update({
    status: "paid", paid_at: new Date().toISOString(),
    archived_at: null, archived_by: null,
    ...(pi ? { stripe_payment_intent: clean(pi, 120) } : {}),
    ...(staffName ? { manual_confirmed_at: new Date().toISOString(),
      manual_confirmed_by: staffName } : {}),
    updated_at: new Date().toISOString(),
  }).eq("checkout_id", checkout.id).in("status", ["pending_payment", "manual_pending"]);
  const { data: orders } = await db.from("gift_money_orders").select("*")
    .eq("checkout_id", checkout.id).order("created_at");
  for (const o of orders ?? []) await fulfilOrder(o.id, { quietStaff: true });
  const { data: after } = await db.from("gift_money_orders").select("*")
    .eq("checkout_id", checkout.id).order("created_at");
  const anyBad = (after ?? []).some((o: any) => o.status === "needs_staff");
  await emailMultiReceipt(claimed, after ?? []);
  await emailMultiStaff(claimed, after ?? [],
    anyBad ? "Gift certificates added — one needs staff" : "Gift certificates added");
  return true;
}


async function giftStatus(req: Request, b: any, ip: string) {
  if (await rateLimited(`gift-status:${ip}`, 60)) return fail(req, GENERIC, 429);
  const code = clean(b.code, 20).toUpperCase();
  if (!/^GM-[A-Z0-9]{4,6}$/.test(code)) return fail(req, GENERIC, 400);
  const { data } = await db.from("gift_money_orders")
    .select("public_code,status,amount_cents,payment_method,payment_amount_cents,from_name,recipient_name,text_status,created_at")
    .eq("public_code", code).maybeSingle();
  if (!data) return fail(req, "Gift not found.", 404);
  const first = clean(data.recipient_name, 80).split(" ")[0];
  return json(req, {
    ok: true, code: data.public_code, status: data.status,
    amount: money(data.amount_cents), fromName: data.from_name,
    recipientFirstName: first, textSent: data.text_status === "sent" || data.text_status === "manual_sent",
    paymentMethod: data.payment_method ?? "stripe",
    paymentAmount: money(data.payment_amount_cents ?? data.amount_cents),
  });
}

// ---------- fulfilment: Lightspeed deposit + customer note + text ----------
// Deposit mechanics (Lightspeed docs, checked Dec 17 2026):
// CreditAccount linked to customer; negative balance = deposit.
// SalePayment: deposit = negative "Credit Account" payment with
// creditAccountID + positive payment of the money collected.
// Changelog two-step: POST Sale with the credit-account payment,
// then PUT Sale attaching the collected payment and completing it.
// Balance is re-read and must move by exactly the gift amount.
const cachedPaymentTypes = new Map<string, { credit: string; gift: string; giftIsFallback: boolean }>();
async function paymentTypes(method = "stripe") {
  const cached = cachedPaymentTypes.get(method);
  if (cached) return cached;
  const d = await ls("PaymentType.json?limit=100", {}, "payment-types");
  const types = asArray(d.PaymentType).filter(notArchived);
  const byName = (re: RegExp) => types.find((t: any) => re.test(clean(t.name, 80)));
  const credit = byName(/^credit account$/i) ?? types.find((t: any) => /credit.?account/i.test(clean(t.type, 40)));
  // Internal-reserved "Gift Card" tender: the negative leg that
  // funds a gift card (tutorial Option 1), distinct from the
  // customer "Credit Account" tender used for account deposits.
  const giftCard = byName(/^gift card$/i);
  const tenderName = method === "venmo" ? "Gift Certificate - Venmo"
    : method === "zelle" ? "Gift Certificate - Zelle"
    : method === "group" ? "Gift Certificate - Group"
    : method === "birth" ? "Birth Welcome Gift Card"
    : method === "pricematch" ? "Price Match Discount" : "Gift Money - Stripe";
  let gift = method === "stripe" && LS_GIFT_PAYMENT_TYPE_ID
    ? types.find((t: any) => String(t.paymentTypeID) === LS_GIFT_PAYMENT_TYPE_ID)
    : method === "stripe" ? byName(/gift (money|certificate)|stripe/i)
    : types.find((t: any) => clean(t.name, 80).toLowerCase() === tenderName.toLowerCase());
  let giftIsFallback = !gift;
  if (!gift) {
    // Collected leg must NOT be Credit Card type: on a $0-total
    // deposit sale Lightspeed treats it as a card refund and 400s
    // "Refunds are insufficient" (Dec 17 $10 test, retry too).
    // Tutorial collected leg is Cash. Use a user-defined tender
    // (behaves like cash, reports honestly), create it once.
    try {
      const created = await ls("PaymentType.json", {
        method: "POST",
        body: JSON.stringify({ name: tenderName, type: "user defined" }),
      }, "payment-type-create");
      gift = created.PaymentType; giftIsFallback = false;
    } catch (e) {
      console.error("gift-money payment-type-create failed",
        e instanceof LsError ? `${e.stage} ${e.status} ${e.lsMessage}` : "");
      gift = byName(/^cash$/i) ?? types.find((t: any) => /cash/i.test(clean(t.type, 40)));
    }
  }
  if (!credit?.paymentTypeID || !gift?.paymentTypeID)
    throw new LsError("payment-types", 0, "Credit Account / gift payment type not found");
  const out = {
    credit: String(credit.paymentTypeID), gift: String(gift.paymentTypeID), giftIsFallback,
    giftCard: giftCard?.paymentTypeID ? String(giftCard.paymentTypeID) : "",
  };
  cachedPaymentTypes.set(method, out);
  return out;
}
async function ensureCreditAccount(customerId: string,
  hint: { phone?: string; name?: string } = {},
): Promise<{ id: string; balance: number; customerId: string }> {
  const cust = await ls(`Customer/${customerId}.json?load_relations=["CreditAccount"]`, {}, "customer-read");
  const c = cust.Customer;
  if (!c || !notArchived(c)) throw new LsError("customer-read", 404, "customer not found/archived");
  let id = clean(c.creditAccountID, 20);
  if (!id || id === "0") {
    const list = await ls(`CreditAccount.json?customerID=${encodeURIComponent(customerId)}&limit=10`,
      {}, "credit-account-list").catch(() => null);
    const found = asArray(list?.CreditAccount).find((a: any) =>
      notArchived(a) && !isTrue(a.giftCard) && String(a.customerID) === customerId);
    if (found) id = String(found.creditAccountID);
  }
  // Mike, Dec 20 2026: recipient has TWO Lightspeed customer
  // records; the gift picked the one without a credit account,
  // the other record has it. Before creating anything, look for
  // another record with the SAME exact cell AND exact name that
  // already has a non-gift-card credit account, and deposit
  // there — no new account, balance stays in one place. More
  // than one such account = ambiguous, needs staff, no deposit.
  let effectiveCustomerId = customerId;
  if (!id || id === "0") {
    const cell = digits(hint.phone ?? "");
    const wantName = clean(hint.name ?? fullName(c), 120).toLowerCase().replace(/\s+/g, " ");
    if (cell.length === 10 && wantName) {
      const base = `Customer.json?load_relations=["Contact"]&archived=false&limit=100&`;
      const urls = ["Contact.mobile", "Contact.phoneHome", "Contact.phoneWork"]
        .map((f) => `${base}${f}=${likePattern(`%${cell.slice(-4)}%`)}`);
      const fetched = await fetchCustomerPages(urls, 5, () => false).catch(() => null);
      const others = (fetched?.customers ?? []).filter((o: any) =>
        String(o.customerID) !== customerId && notArchived(o) &&
        fullName(o).toLowerCase().replace(/\s+/g, " ") === wantName &&
        customerPhones(o).some((ph: any) => phoneDigits(ph.number) === cell));
      const withAccount: { customerId: string; accountId: string }[] = [];
      for (const o of others) {
        const oid = String(o.customerID);
        let aid = clean(o.creditAccountID, 20);
        if (!aid || aid === "0") {
          const list = await ls(
            `CreditAccount.json?customerID=${encodeURIComponent(oid)}&limit=10`,
            {}, "credit-account-list").catch(() => null);
          const found = asArray(list?.CreditAccount).find((a: any) =>
            notArchived(a) && !isTrue(a.giftCard) && String(a.customerID) === oid);
          if (found) aid = String(found.creditAccountID);
        }
        if (aid && aid !== "0") {
          const acct = await ls(`CreditAccount/${aid}.json`, {},
            "credit-account-read").catch(() => null);
          if (acct?.CreditAccount && notArchived(acct.CreditAccount) &&
              !isTrue(acct.CreditAccount.giftCard))
            withAccount.push({ customerId: oid, accountId: aid });
        }
      }
      const distinct = [...new Map(withAccount.map((x) => [x.accountId, x])).values()];
      if (distinct.length > 1)
        throw new LsError("credit-account-duplicate", 0,
          "customer has two records with credit accounts — merge them in Lightspeed, then Retry");
      if (distinct.length === 1) {
        id = distinct[0].accountId;
        effectiveCustomerId = distinct[0].customerId;
        console.error("gift-money duplicate customer record: depositing to existing credit account on the other record");
      }
    }
  }
  if (!id || id === "0") {
    // Dec 20 2026 real $50 gift GM-PBBH failed THREE times here:
    // POST CreditAccount {name,customerID} -> 400 "Code is
    // mandatory"; + giftCard:false boolean -> same; + giftCard:
    // "false" string -> same, fallback code created a GIFT CARD.
    // Root cause (official tutorial developers.lightspeedhq.com/
    // retail/tutorials/creditacounts/): POST CreditAccount is the
    // GIFT CARD create (its only attributes are name/code/
    // customerID; sample with code returns giftCard:"true").
    // A CUSTOMER credit account is created by PUTting the Customer
    // with a nested CreditAccount {name, creditLimit} — "By
    // default, customers have no credit account. To create one,
    // the credit limit must be specified (use 0 for unlimited)."
    // creditLimit 0 matches every existing deposit account sample
    // in the docs (creditLimit:"0", code:"", giftCard:"false").
    // Orphans: the failed attempts may have left an unlinked $0
    // gift-card account named "Customer Credit Account" with our
    // deterministic code for this customer. Archive it (convert
    // PUTs proved giftCard is not editable) so retries never pile
    // up duplicates. Only accounts matching our name+code suffix+
    // $0 balance are touched — a real gift card is never archived.
    const orphanList = await ls(
      `CreditAccount.json?giftCard=true&customerID=${encodeURIComponent(customerId)}&limit=10`,
      {}, "credit-account-orphan-list").catch(() => null);
    const orphan = asArray(orphanList?.CreditAccount).find((a: any) =>
      notArchived(a) && isTrue(a.giftCard) &&
      String(a.customerID) === customerId &&
      clean(a.name, 80) === "Customer Credit Account" &&
      (Number(a.balance) || 0) === 0 &&
      String(a.code ?? "").endsWith(customerId.slice(-4)));
    if (orphan) {
      await ls(`CreditAccount/${String(orphan.creditAccountID)}.json`,
        { method: "DELETE" }, "credit-account-archive-orphan").catch((e) =>
        console.error("gift-money orphan archive failed",
          e instanceof LsError ? e.lsMessage : ""));
    }
  }
  if (!id || id === "0") {
    // Official tutorial create: PUT the Customer with a nested
    // CreditAccount. Name = customer's full name (tutorial: "The
    // name is usually the full name of the customer"), creditLimit
    // must be specified. No code, no giftCard field anywhere.
    const put = await ls(`Customer/${customerId}.json`, {
      method: "PUT",
      body: JSON.stringify({ CreditAccount: {
        name: fullName(c) || "Customer Credit Account", creditLimit: 0,
      } }),
    }, "credit-account-create");
    id = clean(put?.Customer?.creditAccountID, 20);
    if (!id || id === "0") {
      // PUT response may not echo the link; re-read the customer,
      // then fall back to the non-gift-card list for this customer.
      const again = await ls(
        `Customer/${customerId}.json?load_relations=["CreditAccount"]`,
        {}, "customer-read").catch(() => null);
      id = clean(again?.Customer?.creditAccountID, 20);
      if (!id || id === "0") {
        const list = await ls(
          `CreditAccount.json?customerID=${encodeURIComponent(customerId)}&limit=10`,
          {}, "credit-account-list").catch(() => null);
        const found = asArray(list?.CreditAccount).find((a: any) =>
          notArchived(a) && !isTrue(a.giftCard) && String(a.customerID) === customerId);
        if (found) id = String(found.creditAccountID);
      }
    }
    if (!id || id === "0")
      throw new LsError("credit-account-create", 0,
        "Lightspeed did not create a customer credit account — add a deposit to this customer once in Lightspeed, then Retry");
  }
  const acct = await ls(`CreditAccount/${id}.json`, {}, "credit-account-read");
  const a = acct.CreditAccount;
  if (!a || isTrue(a.giftCard)) throw new LsError("credit-account-read", 0, "not a customer credit account");
  return { id, balance: Number(a.balance) || 0, customerId: effectiveCustomerId };
}
// Dec 21 2026 (GM-9ZJK, $126 card gift, message had a pink-heart
// emoji): note_status came back failed even though the deposit was
// Done. Two weak spots: verify/idempotency only looked at the FIRST
// Note record Lightspeed returned (a PUT can land as another record),
// and Lightspeed may reject/strip emoji in the note text. Helpers:
// check EVERY Note record, and a plain-ASCII version of the line for
// one retry (em dash -> hyphen, emoji/non-ASCII removed, text kept).
const noteTexts = (customer: any): string[] =>
  asArray(customer?.Note).map((n: any) =>
    String(typeof n === "string" ? n : n?.note ?? ""));
const notesIncludeCode = (customer: any, code: string): boolean =>
  noteTexts(customer).some((t) => t.includes(code));
const asciiNoteLine = (line: string): string => line
  .replace(/[—–]/g, "-").replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
  .replace(/[^\x00-\x7F]/g, "")
  .replace(/\s+/g, " ").replace(/\s+([.,!?])/g, "$1")
  .replace(/(\w)\s+"/g, '$1"').trim();
// Mike, Dec 20 2026: the Lightspeed customer note for a GROUP gift
// must say how much EACH person gave, e.g. "Group gift from Mike
// Abadi $20, David Fleming $20, Harry A $10". Only paid/confirmed
// chips count; unpaid/pending/cancelled/refunded chips are left out.
// Same person chipping in twice is combined into one total.
const groupNoteFromName = (rows: any[]): string => {
  const totals = new Map<string, { name: string; cents: number }>();
  for (const r of rows.filter((x: any) => x.status === "paid")) {
    const name = clean(r.contributor_name, 60);
    if (!name) continue;
    const cur = totals.get(name.toLowerCase()) ?? { name, cents: 0 };
    cur.cents += Number(r.amount_cents) || 0;
    totals.set(name.toLowerCase(), cur);
  }
  if (!totals.size) return "";
  return clean(`Group gift from ${[...totals.values()]
    .map((t) => `${t.name} ${money(t.cents)}`).join(", ")}`, 2000);
};
async function appendCustomerNote(order: any): Promise<boolean> {
  if ((order.payment_method ?? "") === "group") {
    try {
      const { data: group, error } = await db.from("gift_groups").select("id")
        .eq("final_order_id", order.id).maybeSingle();
      if (error) logDbError("group-note-amounts", error);
      else if (group?.id) {
        const fromName = groupNoteFromName(await groupRows(group.id));
        // Local copy only: the customer note gets this amounts line.
        // The recipient text renders its own name/amount list from
        // the stored from_name (Mike Dec 23 2026, one message).
        if (fromName) order = { ...order, from_name: fromName };
      }
    } catch (e) {
      // Never lose the note over the breakdown: fall through and
      // write the names-only note exactly as before.
      console.error("gift-money group note amounts failed", order.public_code,
        String(e).slice(0, 200));
    }
  }
  const date = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York" });
  const line = `[${date}] Gift certificate ${money(order.amount_cents)} from ${order.from_name}` +
    (order.message ? ` — "${clean(order.message, 240)}"` : "") +
    ` (${order.public_code})`;
  try {
    const readNotes = () => ls(
      `Customer/${order.recipient_customer_id}.json?load_relations=["Note"]`,
      {}, "customer-note-read");
    const putNote = (noteLine: string, existing: string) => ls(
      `Customer/${order.recipient_customer_id}.json`, {
        method: "PUT",
        body: JSON.stringify({
          Note: { note: (existing ? existing + "\n" + noteLine : noteLine).slice(-8000), isPublic: false },
        }),
      }, "customer-note-update");
    const d = await readNotes();
    if (notesIncludeCode(d?.Customer, order.public_code)) return true; // already appended
    const existing = clean(noteTexts(d?.Customer)[0] ?? "", 20000);
    await putNote(line, existing);
    // Verify against ALL Note records: a silently-ignored Note PUT
    // must not read as done, and the PUT may land as a new record
    // behind the first one.
    let check = await readNotes();
    if (notesIncludeCode(check?.Customer, order.public_code)) return true;
    // Retry once with emoji/non-ASCII stripped (Lightspeed may
    // reject or mangle them); the words and code stay.
    const stripped = asciiNoteLine(line);
    if (stripped !== line) {
      await putNote(stripped, existing);
      check = await readNotes();
      if (notesIncludeCode(check?.Customer, order.public_code)) return true;
    }
    return false;
  } catch (e) {
    console.error("gift-money note failed", order.public_code,
      e instanceof LsError ? `${e.stage} ${e.status} ${e.lsMessage}` : String(e).slice(0, 200));
    return false;
  }
}
// Mike Dec 23 2026 (approved sample, "Love it move live"): a
// group gift text carries ONE message only — the group starter's
// (organizer's) — never every contributor's message joined
// together, which made the text very long. The text lists each
// contributor's name and amount, then the one message once.
// Stored on the final order by completeGroup: from_name is
// "Name — $amt; Name — $amt" (same person combined, paid chips
// only) and message is that one starter message. Chip-in
// messages from everyone else stay saved/staff-visible; they are
// just not texted. If the organizer left no message (or never
// chipped in), the first paid message is the one message, so a
// group text never carries more than one.
const groupTextFromList = (rows: any[]): string => {
  const totals = new Map<string, { name: string; cents: number }>();
  for (const r of rows.filter((x: any) => x.status === "paid")) {
    const name = clean(r.contributor_name, 60);
    if (!name) continue;
    const cur = totals.get(name.toLowerCase()) ?? { name, cents: 0 };
    cur.cents += Number(r.amount_cents) || 0;
    totals.set(name.toLowerCase(), cur);
  }
  return [...totals.values()]
    .map((t) => `${t.name} — ${money(t.cents)}`).join("; ");
};
const groupOneMessage = (group: any, rows: any[]): string => {
  // Mike Dec 23 2026: the starter writes the message when creating
  // the group; chip-in box is greyed out showing it, unchangeable.
  const organizerMessage = cleanMessage(group?.organizer_message, 240);
  if (organizerMessage) return organizerMessage;
  const withMessage = rows.filter((x: any) =>
    x.status === "paid" && cleanMessage(x.message, 240));
  if (!withMessage.length) return "";
  const organizerPhone = digits(group?.organizer_phone);
  const organizerName = clean(group?.organizer_name, 60).toLowerCase();
  const starter =
    withMessage.find((x: any) =>
      organizerPhone && digits(x.contributor_phone) === organizerPhone) ??
    withMessage.find((x: any) =>
      organizerName &&
      clean(x.contributor_name, 60).toLowerCase() === organizerName) ??
    withMessage[0];
  return cleanMessage(starter.message, 240);
};
const recipientText = (order: any) => {
  // New group orders only (stored name/amount list). Older
  // completed group orders keep the old rendering below, so a
  // text already waiting in the staff queue does not change.
  if ((order.payment_method ?? "") === "group" &&
      String(order.from_name ?? "").includes(" — $")) {
    const lines = String(order.from_name).split("; ")
      .map((s: string) => clean(s, 120)).filter(Boolean);
    const msg = clean(order.message, 240);
    return `Hey ${clean(order.recipient_name, 80).split(" ")[0]}, please confirm you received this message. ` +
      `This is Baby Central. You received a ${money(order.amount_cents)} group gift certificate to your account.\n\n` +
      `From:\n${lines.map((l: string) => `• ${l}`).join("\n")}` +
      (msg ? `\n\nMessage:\n"${msg}"` : "");
  }
  if ((order.payment_method ?? "") === "group") {
    // Older completed group order: old rendering, unchanged.
    return `Hey ${clean(order.recipient_name, 80).split(" ")[0]}, please confirm you received this message. ` +
      `This is Baby Central. You received a ${money(order.amount_cents)} gift certificate to your account from ${order.from_name}.` +
      (order.message ? ` Message: "${clean(order.message, 240)}"` : "");
  }
  // Mike Dec 23 2026: single-gift text EXACTLY like his format:
  // confirm, blank line, account line, then From and Message on
  // ONE line. No message -> From line only.
  const singleMsg = clean(order.message, 240);
  return `Hey ${clean(order.recipient_name, 80).split(" ")[0]}, please confirm you received this message.\n\n` +
    `This is Baby Central. You received a ${money(order.amount_cents)} gift certificate to your account.\n` +
    `From: ${order.from_name}` +
    (singleMsg ? ` - Message: "${singleMsg}"` : "");
};
async function sendRecipientText(order: any): Promise<{ status: string; provider: string; id?: string }> {
  const to = digits(order.recipient_phone);
  if (to.length !== 10) return { status: "no_phone", provider: TEXT_PROVIDER };
  const body = recipientText(order);
  try {
    if (TEXT_PROVIDER === "ikeono" && IKEONO_API_KEY) {
      // Ikeono Partner API (ikeono.com/partner-api, checked Dec 17 2026):
      // POST /v1/messages. Partner access + exact payload must be
      // confirmed with Ikeono before go-live; failure falls to manual.
      const r = await fetchTimeout(`${IKEONO_API_BASE}/v1/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${IKEONO_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ to: `+1${to}`, body }),
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`ikeono ${r.status} ${clean(out?.error ?? "", 120)}`);
      return { status: "sent", provider: "ikeono", id: clean(out?.id ?? out?.messageId, 80) || undefined };
    }
    if (TEXT_PROVIDER === "twilio" && TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN && TWILIO_FROM) {
      const r = await fetchTimeout(
        `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`, {
          method: "POST",
          headers: {
            Authorization: "Basic " + btoa(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`),
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ To: `+1${to}`, From: TWILIO_FROM, Body: body }),
        });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`twilio ${r.status} ${clean(out?.message, 120)}`);
      return { status: "sent", provider: "twilio", id: clean(out?.sid, 80) || undefined };
    }
  } catch (e) {
    console.error("gift-money text failed", order.public_code, String(e).slice(0, 200));
    return { status: "failed", provider: TEXT_PROVIDER };
  }
  return { status: "manual_pending", provider: "manual" };
}


// ---------- staff email (every transaction) ----------
async function emailStaff(order: any, headline: string) {
  if (!RESEND_API_KEY || !GIFT_NOTIFY_EMAILS.length) return;
  // Once per headline state: pending manual / fulfilled / needs_staff / refund.
  const marker = `${headline}:${order.public_code}`;
  const { data: prior } = await db.from("kiosk_audit").select("id")
    .eq("event", "gift-staff-email").eq("rate_key", `gift-email:${marker}`).limit(1);
  if (prior?.length) return;
  const esc = (v: unknown) => clean(v, 300).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const rows: [string, string][] = [
    ["Gift", order.public_code], ["Amount", money(order.amount_cents)],
    ["Paid by", methodLabel(order.payment_method ?? "stripe")],
    ["Payment to check", money(order.payment_amount_cents ?? order.amount_cents) +
      ((order.fee_cents ?? 0) > 0 ? ` (includes ${money(order.fee_cents)} fee)` : "")],
    ["From (giver)", order.from_name], ["Buyer", `${order.buyer_name} ${order.buyer_phone}`],
    ["Recipient", order.recipient_name], ["Recipient cell", order.recipient_phone],
    ["Message", order.message || "—"], ["Status", headline],
    ["Customer note", order.note_status ?? "pending"],
    ["Recipient text", order.text_status ?? "pending"],
    ["Lightspeed sale", order.ls_sale_id ?? "—"],
    ...(order.error ? [["Needs attention", order.error] as [string, string]] : []),
  ];
  try {
    const r = await fetchTimeout("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: GIFT_EMAIL_FROM, to: GIFT_NOTIFY_EMAILS,
        subject: `Gift certificate ${money(order.amount_cents)} from ${clean(order.from_name, 60)} to ${clean(order.recipient_name, 60)} — ${headline}`,
        html: `<h2>${esc(headline)}</h2><table>` +
          rows.map(([k, v]) => `<tr><td><b>${esc(k)}</b></td><td>${esc(v)}</td></tr>`).join("") +
          `</table><p>Staff page: ${TEMP_GIFT_PAGE_URL}staff.html</p>`,
      }),
    });
    if (!r.ok) throw new Error(`resend ${r.status}`);
    await audit("gift-staff-email", `gift-email:${marker}`, { to: GIFT_NOTIFY_EMAILS.length });
  } catch (e) {
    console.error("gift-money staff email failed", order.public_code, String(e).slice(0, 200));
  }
}


// ---------- all gift emails (Mike approved samples Dec 20 2026) ----------
// Organizer, I-Paid acknowledgement, not-seen/cancelled, refund,
// group-completion and email-failure alerts. Every send is audit-
// marked once per event; failures alert staff (orders1) once and
// never block money movement. Recipient email is never collected.
const emailSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function sendResend(payload: Record<string, unknown>): Promise<boolean> {
  if (!RESEND_API_KEY) return false;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await emailSleep(Math.min(8000, 1000 * 2 ** (attempt - 1)));
    try {
      const r = await fetchTimeout("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (r.ok) return true;
      if (r.status !== 429 && r.status < 500) return false;
      const retryAfter = Number(r.headers.get("retry-after"));
      if (retryAfter > 0) await emailSleep(Math.min(10000, retryAfter * 1000));
    } catch { /* retry below */ }
  }
  return false;
}
async function emailFailureAlert(marker: string, what: string) {
  const key = `gift-email-failed:${marker}`;
  const { data: prior } = await db.from("kiosk_audit").select("id")
    .eq("event", "gift-email-failed").eq("rate_key", key).limit(1);
  if (prior?.length) return;
  await audit("gift-email-failed", key, { what });
  if (!GIFT_NOTIFY_EMAILS.length) return;
  await sendResend({ from: GIFT_EMAIL_FROM, to: GIFT_NOTIFY_EMAILS,
    subject: `Gift email did not send — ${what}`,
    text: `A gift email did not send: ${what}. Check the staff page. ` +
      `For a buyer receipt, use Resend receipt on the gift/chip-in. ` +
      `Staff page: https://gift.mystrollers.com/staff.html`,
    html: `<h2>Gift email did not send</h2><p>${escHtml(what)}</p>` +
      `<p>Check the staff page. For a buyer receipt, use <b>Resend receipt</b> ` +
      `on the gift/chip-in.</p><p>Staff page: https://gift.mystrollers.com/staff.html</p>` });
}
async function emailOnce(opts: {
  marker: string; to: unknown; subject: string; heading: string;
  lines: string[]; rows?: [string, string][]; force?: boolean;
}): Promise<boolean> {
  const to = clean(opts.to, 200);
  if (!to || !isEmail(to)) return false;
  const key = `gift-email:${opts.marker}`;
  if (!opts.force) {
    const { data: prior } = await db.from("kiosk_audit").select("id")
      .eq("event", "gift-customer-email").eq("rate_key", key).limit(1);
    if (prior?.length) return true;
  }
  const rows = opts.rows ?? [];
  const ok = await sendResend({ from: GIFT_EMAIL_FROM, to: [to],
    reply_to: "support@mystrollers.com",
    subject: opts.subject,
    text: [opts.heading, "", ...opts.lines, "",
      ...rows.map(([k, v]) => `${k}: ${v}`), "",
      "Questions? Call Baby Central at 718-372-2229.",
      "Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223"].join("\n"),
    html: `<h2>${escHtml(opts.heading)}</h2>` +
      opts.lines.map((l) => `<p>${escHtml(l)}</p>`).join("") +
      (rows.length ? `<table>${rows.map(([k, v]) =>
        `<tr><td><b>${escHtml(k)}</b></td><td>${escHtml(v)}</td></tr>`).join("")}</table>` : "") +
      `<p>Questions? Call Baby Central at 718-372-2229.<br>` +
      `Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223</p>` });
  if (ok) await audit("gift-customer-email", key, { subject: opts.subject });
  else await emailFailureAlert(opts.marker, opts.subject);
  return ok;
}
const groupLink = (group: any) =>
  `https://gift.mystrollers.com/group.html?g=${group.public_code}`;
async function emailOrganizerCreated(group: any) {
  await emailOnce({ marker: `organizer-created:${group.public_code}`,
    to: group.organizer_email,
    subject: `Your group gift for ${recipientDisplay(group.recipient_name)} is ready (${group.public_code})`,
    heading: `Your group gift for ${recipientDisplay(group.recipient_name)} is ready.`,
    lines: [`Share this link: ${groupLink(group)}`,
      "Friends can chip in by card, Venmo, or Zelle. We will email you when someone chips in and when the group gift finishes."],
    rows: [["Group gift", clean(group.title, 100) || "Group Gift"],
      ["Goal", money(group.goal_cents)],
      ["Finish date", receiptDate(group.deadline_at)],
      ["Group code", group.public_code]] });
}
async function emailOrganizerProgress(group: any, contrib: any) {
  const rows = await groupRows(group.id);
  const collected = groupCollected(rows);
  await emailOnce({ marker: `organizer-chip:${contrib.public_code}`,
    to: group.organizer_email,
    subject: `Someone chipped in — ${money(collected)} of ${money(group.goal_cents)} collected (${group.public_code})`,
    heading: "Someone chipped in!",
    lines: [`${clean(contrib.contributor_name, 80)} chipped in ${money(contrib.amount_cents)}.`,
      `Collected so far: ${money(collected)} of ${money(group.goal_cents)}.`,
      `Share link: ${groupLink(group)}`],
    rows: [["For", recipientDisplay(group.recipient_name)],
      ["Group code", group.public_code]] });
}
async function emailOrganizerFinished(group: any, outcome: string, collected: number, closedBy = "") {
  const done = outcome === "completed";
  const empty = outcome === "expired";
  await emailOnce({ marker: `organizer-finished:${group.public_code}:${outcome}`,
    to: group.organizer_email,
    subject: done ? `Your group gift finished — ${money(collected)} added (${group.public_code})`
      : empty ? `Your group gift ended — nothing collected (${group.public_code})`
      : `Your group gift needs our help (${group.public_code})`,
    heading: done ? "Your group gift finished."
      : empty ? "Your group gift ended." : "Your group gift needs our help.",
    lines: [done
      ? `${money(collected)} was added to ${recipientDisplay(group.recipient_name)}'s Baby Central account.`
      : empty ? "Nothing was collected, so no money was added."
      : `We collected ${money(collected)} and are finishing adding it. We will take care of it — call us if you have questions.`,
      ...(closedBy && closedBy !== "goal" && closedBy !== "deadline"
        ? ["The group gift was closed by the store."] : [])],
    rows: [["Goal", money(group.goal_cents)], ["Collected", money(collected)],
      ["Group code", group.public_code]] });
  if (done) {
    const rows = await groupRows(group.id);
    for (const c of rows.filter((r: any) => r.status === "paid")) {
      await emailOnce({ marker: `contributor-complete:${group.public_code}:${c.public_code}`,
        to: c.contributor_email,
        subject: `Group gift complete — ${money(collected)} added for ${recipientDisplay(group.recipient_name)}`,
        heading: "The group gift is complete!",
        lines: [`Thank you for chipping in ${money(c.amount_cents)}.`,
          `The group collected ${money(collected)}, and it was added to ${recipientDisplay(group.recipient_name)}'s Baby Central account.`],
        rows: [["Your chip-in", money(c.amount_cents)], ["Chip code", c.public_code],
          ["Group code", group.public_code]] });
    }
  }
}
async function emailManualAck(x: { to: unknown; name: unknown; code: string;
  method: string; giftCents: number; paymentCents: number;
  recipientName: unknown; group: boolean }) {
  const method = methodLabel(x.method);
  await emailOnce({ marker: `manual-ack:${x.code}`, to: x.to,
    subject: `We received your ${method} payment claim — ${money(x.paymentCents)} (${x.code})`,
    heading: "We received your payment claim.",
    lines: [`We received your ${method} payment claim for ${money(x.paymentCents)}.`,
      x.group
        ? `We will confirm it, then count your ${money(x.giftCents)} chip-in toward the group gift for ${recipientDisplay(x.recipientName)}.`
        : `We will confirm it, then add the ${money(x.giftCents)} gift certificate to ${recipientDisplay(x.recipientName)}'s Baby Central account.`,
      "You will get a receipt email after we confirm the payment."],
    rows: [[x.group ? "Chip code" : "Gift code", x.code],
      ["Payment to confirm", money(x.paymentCents)]] });
}
async function emailPaymentNotSeen(x: { to: unknown; code: string; method: string;
  paymentCents: number; checkedAt: unknown; group: boolean; cancelled?: boolean }) {
  const method = methodLabel(x.method);
  const stamp = clean(x.checkedAt, 40) || new Date().toISOString();
  await emailOnce({ marker: `${x.cancelled ? "chip-cancelled" : "payment-not-seen"}:${x.code}:${stamp}`,
    to: x.to,
    subject: x.cancelled ? `Your group chip-in was cancelled (${x.code})`
      : `We could not find your ${method} payment yet (${x.code})`,
    heading: x.cancelled ? "Your chip-in was cancelled."
      : "We could not find your payment yet.",
    lines: [x.cancelled
      ? "We cancelled this chip-in because the payment did not come through. If you did pay, please call Baby Central at 718-372-2229."
      : `Please check the amount (${money(x.paymentCents)}) and the code ${x.code} in your ${method} payment, or call Baby Central at 718-372-2229.`,
      ...(x.cancelled ? [] : ["Your gift is still waiting — no money has been added yet."])],
    rows: [[x.group ? "Chip code" : "Gift code", x.code],
      ["Payment amount", money(x.paymentCents)]] });
}
async function emailRefundNotice(x: { to: unknown; code: string; amountCents: number;
  kind: string; group: boolean }) {
  const disputed = x.kind.includes("dispute");
  await emailOnce({ marker: `refund-notice:${x.code}:${disputed ? "dispute" : "refund"}`,
    to: x.to,
    subject: `Your ${money(x.amountCents)} ${x.group ? "group chip-in" : "gift certificate"} payment was ${disputed ? "disputed" : "refunded"} (${x.code})`,
    heading: disputed ? "Your payment was disputed." : "Your payment was refunded.",
    lines: [`Your ${money(x.amountCents)} ${x.group ? "group chip-in" : "gift certificate"} payment was ${disputed ? "disputed" : "refunded"}.`,
      "Please call Baby Central at 718-372-2229 if you have questions."],
    rows: [[x.group ? "Chip code" : "Gift code", x.code], ["Amount", money(x.amountCents)]] });
}

// ---------- buyer receipt email (paid/confirmed only) ----------
// Mike Dec 20 2026: a Zelle buyer confirmed by staff got no receipt.
// The buyer/contributor email was collected but only staff were emailed.
// Send one Resend receipt after payment is actually confirmed: Stripe
// webhook paid, or staff confirms Venmo/Zelle was seen. Never on
// checkout creation or the buyer's "I Paid" claim. Audit marker makes
// retries/webhook redelivery send at most once; a failed send leaves no
// marker, so a later retry can still deliver it. Receipt failure never
// blocks deposit/fulfilment. No recipient email is ever used.
const escHtml = (v: unknown) => clean(v, 500)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");
const recipientDisplay = (name: unknown) => {
  const parts = clean(name, 80).split(" ").filter(Boolean);
  return parts[0] ? parts[0] + (parts[1] ? ` ${parts[1][0]}.` : "") : "your friend";
};
const receiptDate = (iso: unknown) => {
  const d = new Date(String(iso ?? ""));
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", month: "long", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(Number.isFinite(d.getTime()) ? d : new Date());
};
async function emailBuyerReceipt(receipt: {
  to: unknown; buyerName: unknown; code: string; kind: string;
  giftCents: number; paymentCents: number; feeCents: number;
  method: string; recipientName: unknown; fromName?: unknown;
  message?: unknown; paidAt?: unknown; statusLine: string; force?: boolean;
}): Promise<boolean> {
  const to = clean(receipt.to, 200);
  if (!RESEND_API_KEY || !to || !isEmail(to)) return false;
  const marker = `gift-receipt:${receipt.code}`;
  const { data: prior } = await db.from("kiosk_audit").select("id")
    .eq("event", "gift-buyer-receipt").eq("rate_key", marker).limit(1);
  if (prior?.length && !receipt.force) return true;
  const method = methodLabel(receipt.method);
  const rows: [string, string][] = [
    ["Gift amount", money(receipt.giftCents)],
    ...(receipt.feeCents > 0
      ? [["Venmo fees", money(receipt.feeCents)] as [string, string]] : []),
    ["Total paid", money(receipt.paymentCents)],
    ["Paid by", method],
    ["For", recipientDisplay(receipt.recipientName)],
    ...(receipt.fromName ? [["From", clean(receipt.fromName, 120)] as [string, string]] : []),
    ...(receipt.message ? [["Message", clean(receipt.message, 240)] as [string, string]] : []),
    ["Gift code", receipt.code],
    ["Payment confirmed", receiptDate(receipt.paidAt)],
  ];
  const firstName = clean(receipt.buyerName, 80).split(" ")[0];
  const subject = `Baby Central gift certificate receipt — ${money(receipt.giftCents)} (${receipt.code})`;
  const text = [
    `Hi${firstName ? ` ${firstName}` : ""},`,
    "",
    "Thank you. Your Baby Central gift certificate payment is confirmed.",
    receipt.statusLine,
    "",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    "",
    "Questions? Call Baby Central at 718-372-2229.",
    "Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223",
  ].join("\n");
  try {
    const sentOk = await sendResend({
        from: GIFT_EMAIL_FROM, to: [to],
        reply_to: "support@mystrollers.com",
        subject, text,
        html: `<h2>Thank you${firstName ? `, ${escHtml(firstName)}` : ""}!</h2>` +
          `<p>Your Baby Central gift certificate payment is confirmed.</p>` +
          `<p>${escHtml(receipt.statusLine)}</p><table>` +
          rows.map(([k, v]) => `<tr><td><b>${escHtml(k)}</b></td><td>${escHtml(v)}</td></tr>`).join("") +
          `</table><p>Questions? Call Baby Central at 718-372-2229.<br>` +
          `Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223</p>`,
    });
    if (!sentOk) throw new Error("resend failed");
    if (!prior?.length) await audit("gift-buyer-receipt", marker, {
      kind: receipt.kind, method: receipt.method,
      giftCents: receipt.giftCents, paymentCents: receipt.paymentCents,
    });
    if (receipt.force) await audit("gift-buyer-receipt-resend",
      `gift-receipt-resend:${receipt.code}:${Date.now()}`, { kind: receipt.kind });
    return true;
  } catch (e) {
    console.error("gift-money buyer receipt failed", receipt.code, String(e).slice(0, 200));
    await emailFailureAlert(`receipt:${receipt.code}`,
      `Buyer receipt ${receipt.code} to ${to}`);
    return false;
  }
}
async function emailSingleBuyerReceipt(order: any, fulfilled: boolean, force = false): Promise<boolean> {
  // The group completion order's buyer_email is the organizer, who did
  // not pay the collected total. Contributors get their own receipts.
  if ((order.payment_method ?? "stripe") === "group") return false;
  if (order.checkout_id) return false; // multi: combined receipt only
  return await emailBuyerReceipt({ force,
    to: order.buyer_email, buyerName: order.buyer_name, code: order.public_code,
    kind: "single", giftCents: order.amount_cents,
    paymentCents: order.payment_amount_cents ?? order.amount_cents,
    feeCents: order.fee_cents ?? 0, method: order.payment_method ?? "stripe",
    recipientName: order.recipient_name, fromName: order.from_name,
    message: order.message, paidAt: order.paid_at,
    statusLine: fulfilled
      ? `The ${money(order.amount_cents)} gift certificate has been added to ${recipientDisplay(order.recipient_name)}'s Baby Central account.`
      : `We are adding the ${money(order.amount_cents)} gift certificate to ${recipientDisplay(order.recipient_name)}'s Baby Central account.`,
  });
}
async function emailGroupBuyerReceipt(contrib: any, group?: any, force = false): Promise<boolean> {
  const g = group ?? (await db.from("gift_groups").select("*")
    .eq("id", contrib.group_id).maybeSingle()).data;
  if (!g) return false;
  return await emailBuyerReceipt({ force,
    to: contrib.contributor_email, buyerName: contrib.contributor_name,
    code: contrib.public_code, kind: "group-chip",
    giftCents: contrib.amount_cents,
    paymentCents: contrib.payment_amount_cents ?? contrib.amount_cents,
    feeCents: contrib.fee_cents ?? 0, method: contrib.payment_method,
    recipientName: g.recipient_name, fromName: contrib.contributor_name,
    message: cleanMessage(g.organizer_message, 240), paidAt: contrib.paid_at,
    statusLine: `Your ${money(contrib.amount_cents)} chip-in is counted toward the group gift ` +
      `"${clean(g.title, 100) || "Group Gift"}" for ${recipientDisplay(g.recipient_name)}. ` +
      "The collected total goes into their Baby Central account when the group gift completes.",
  });
}

// Claim + fulfil exactly once. Safe to call from webhook, staff retry,
// or status poll: the status transition is the lock, ls_sale_id is
// saved before the completing PUT, and an existing sale is inspected
// instead of duplicated.
async function fulfilOrder(orderId: string,
    opts: { quietStaff?: boolean } = {}): Promise<void> {
  const { data: claimed } = await db.from("gift_money_orders")
    .update({ status: "fulfilling", archived_at: null, archived_by: null,
      updated_at: new Date().toISOString() })
    .eq("id", orderId).in("status", ["paid", "needs_staff"])
    .select("*").maybeSingle();
  if (!claimed) return; // already fulfilling/fulfilled, or not paid
  const order = claimed;
  const amount = order.amount_cents / 100;
  try {
    const credit = await ensureCreditAccount(order.recipient_customer_id,
      { phone: order.recipient_phone, name: order.recipient_name });
    const types = await paymentTypes(order.payment_method ?? "stripe");
    let saleId = clean(order.ls_sale_id, 20);
    let balanceBefore = order.ls_balance_before != null ? Number(order.ls_balance_before) : credit.balance;
    // Tutorial amounts are correct (-amount Credit Account deposit,
    // +amount collected, total 0), but a failed completing PUT can
    // leave its collected leg saved on the uncompleted sale. The
    // Dec 17 $10 sale was poisoned that way: first leg was Credit
    // Card type, so every retry re-completed a refund-shaped sale
    // and 400'd "Refunds are insufficient" without ever trying the
    // fixed tender. Retry therefore inspects the old sale: a clean
    // sale completes in place; a poisoned one is archived (DELETE
    // archives an uncompleted sale, per Sale docs) ONLY after
    // verifying the credit balance has not moved, then a fresh
    // sale is created. Balance moved = never abandon, needs staff.
    if (saleId) {
      const old = await ls(`Sale/${saleId}.json?load_relations=["SalePayments"]`, {}, "gift-sale-read");
      const oldPayments = asArray(old?.Sale?.SalePayments?.SalePayment).filter((p: any) => !isTrue(p.archived));
      const depositLeg = oldPayments.find((p: any) =>
        Math.abs(Number(p.amount) + amount) < 0.005 &&
        String(p.paymentTypeID) === types.credit &&
        String(p.creditAccountID ?? credit.id) === credit.id);
      const collectedLegs = oldPayments.filter((p: any) =>
        Number(p.amount) > 0 && Math.abs(Number(p.amount) - amount) < 0.005);
      const cleanCollected = collectedLegs.length === 1 &&
        String(collectedLegs[0].paymentTypeID) === types.gift;
      const poisoned = !isTrue(old?.Sale?.completed) && (
        isTrue(old?.Sale?.archived) || isTrue(old?.Sale?.voided) || !depositLeg ||
        collectedLegs.length > 1 ||
        (collectedLegs.length === 1 && !cleanCollected) ||
        // A collected leg already saved + a prior out-of-balance
        // failure means completing this sale already proved bad.
        (collectedLegs.length === 1 && /out of balance/i.test(order.error ?? "")));
      if (poisoned) {
        if (Math.abs(credit.balance - balanceBefore) > 0.005)
          throw new LsError("balance-verify", 0,
            `old sale ${saleId} poisoned but balance moved (before ${balanceBefore}, now ${credit.balance}) — not abandoning`);
        if (!isTrue(old?.Sale?.archived))
          await ls(`Sale/${saleId}.json`, { method: "DELETE" }, "gift-sale-archive");
        const check = await ls(`CreditAccount/${credit.id}.json`, {}, "credit-account-verify");
        const balNow = Number(check.CreditAccount.balance) || 0;
        if (Math.abs(balNow - balanceBefore) > 0.005)
          throw new LsError("balance-verify", 0,
            `balance changed archiving old sale ${saleId} (before ${balanceBefore}, now ${balNow})`);
        await audit("gift-sale-abandoned", `gift:${order.public_code}`,
          { oldSaleId: saleId, balance: balNow });
        saleId = ""; balanceBefore = balNow;
        await db.from("gift_money_orders").update({
          ls_sale_id: null, ls_balance_before: balanceBefore,
          updated_at: new Date().toISOString(),
        }).eq("id", order.id);
      }
    }
    if (!saleId) {
      const sale = await ls("Sale.json", {
        method: "POST",
        body: JSON.stringify({
          customerID: credit.customerId, shopID: await shopId(),
          employeeID: await employeeId(), registerID: await registerId(),
          SalePayments: { SalePayment: [{
            amount: -amount, paymentTypeID: types.credit,
            creditAccountID: credit.id,
          }] },
        }),
      }, "gift-sale-create");
      saleId = String(sale.Sale.saleID);
      await db.from("gift_money_orders").update({
        ls_sale_id: saleId, ls_credit_account_id: credit.id,
        ls_balance_before: balanceBefore, updated_at: new Date().toISOString(),
      }).eq("id", order.id);
    }
    // Complete with the collected Stripe money (skip if already done).
    const existing = await ls(`Sale/${saleId}.json?load_relations=["SalePayments"]`, {}, "gift-sale-read");
    const payments = asArray(existing?.Sale?.SalePayments?.SalePayment);
    const alreadyCollected = payments.some((p: any) =>
      Number(p.amount) > 0 && Math.abs(Number(p.amount) - amount) < 0.005 &&
      String(p.paymentTypeID) === types.gift && !isTrue(p.archived));
    if (!isTrue(existing?.Sale?.completed)) {
      // Lightspeed gift-card tutorial, Option 1 step 2: the completing
      // PUT carries ONLY the new collected payment, minimal payload
      // amount + paymentTypeID. If that leg is already on a clean
      // sale, PUT completed:true with no payments — never a second leg.
      await ls(`Sale/${saleId}.json`, {
        method: "PUT",
        body: JSON.stringify(alreadyCollected ? { completed: true } : {
          completed: true,
          SalePayments: { SalePayment: [{
            amount, paymentTypeID: types.gift,
          }] },
        }),
      }, "gift-sale-complete");
    }
    const after = await ls(`CreditAccount/${credit.id}.json`, {}, "credit-account-verify");
    const balanceAfter = Number(after.CreditAccount.balance) || 0;
    const moved = Math.round((balanceBefore - balanceAfter) * 100);
    if (moved !== order.amount_cents)
      throw new LsError("balance-verify", 0,
        `balance moved ${moved} cents, expected ${order.amount_cents} (before ${balanceBefore}, after ${balanceAfter})`);
    const noteOk = await appendCustomerNote({ ...order, recipient_customer_id: credit.customerId });
    const text = await sendRecipientText(order);
    await db.from("gift_money_orders").update({
      status: "fulfilled", ls_credit_account_id: credit.id, ls_sale_id: saleId,
      ls_balance_before: balanceBefore, ls_balance_after: balanceAfter,
      note_status: noteOk ? "done" : "failed",
      text_status: text.status, text_provider: text.provider,
      text_message_id: text.id ?? null,
      text_sent_at: text.status === "sent" ? new Date().toISOString() : null,
      error: [
        types.giftIsFallback ? `Recorded under Cash payment type — create the gift tender for ${methodLabel(order.payment_method ?? "stripe")}.` : "",
        noteOk ? "" : "Customer note did not verify — add by hand.",
        text.status === "failed" ? "Recipient text failed — resend from staff page." : "",
        text.status === "manual_pending" ? "Text waiting in staff queue (manual provider)." : "",
      ].filter(Boolean).join(" ") || null,
      fulfilled_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    }).eq("id", order.id);
    await audit("gift-fulfilled", `gift:${order.public_code}`,
      { amountCents: order.amount_cents, noteOk, textStatus: text.status });
    await emailSingleBuyerReceipt(order, true);
    if (!opts.quietStaff) await emailStaff({ ...order, note_status: noteOk ? "done" : "failed",
      text_status: text.status, ls_sale_id: saleId,
      error: noteOk && text.status !== "failed" ? null : "Check note/text on staff page." },
      "Gift certificate added");
  } catch (e) {
    const msg = e instanceof LsError ? `${e.stage} ${e.status} ${e.lsMessage}` : String(e).slice(0, 300);
    console.error("gift-money fulfil failed", order.public_code, msg);
    await db.from("gift_money_orders").update({
      status: "needs_staff", error: msg, updated_at: new Date().toISOString(),
    }).eq("id", order.id);
    await audit("gift-needs-staff", `gift:${order.public_code}`, { error: msg });
    // Payment was confirmed even if deposit needs staff help; buyer
    // still gets their one receipt, worded as being added.
    await emailSingleBuyerReceipt(order, false);
    if (!opts.quietStaff)
      await emailStaff({ ...order, error: msg }, "Gift certificate NEEDS STAFF");
  }
}


// ---------- group gifting (hidden link, Dec 19 2026) ----------
// gift.mystrollers.com/group.html?g=GG-XXXXXXXX — not linked from the
// live gift page. Safe defaults: goal $20-$1,000 (Mike Dec 25), chip $10 up to what
// is left (never overfunded), deadline default 14 days (max 60).
// Only CONFIRMED money counts (Stripe paid, or Venmo/Zelle staff saw).
// At goal / deadline / staff close, collected total is deposited ONCE
// as one normal order (payment_method "group") through fulfilOrder:
// Lightspeed deposit + customer note + one recipient text naming
// everyone. Unpaid/pending chips never deposit.
const groupCode = () => "GG-" + [...crypto.getRandomValues(new Uint8Array(8))]
  .map((x) => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[x % 31]).join("");
const contribCode = () => "GC-" + [...crypto.getRandomValues(new Uint8Array(6))]
  .map((x) => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[x % 31]).join("");
const GROUP_MIN_GOAL = 2000, GROUP_MAX_GOAL = 100000, GROUP_MIN_CHIP = 1000;
// Mike Dec 25 2026 correction: group goal $20-$1,000 (not $10/$25),
// $10 min chip/reserve kept ($20 goal = $10 + $10).
const groupMinChipCents = (goalCents: number) => GROUP_MIN_CHIP;

async function groupRows(groupId: string) {
  const { data } = await db.from("gift_group_contributions").select("*")
    .eq("group_id", groupId).order("created_at", { ascending: true });
  return data ?? [];
}
const groupCollected = (rows: any[]) =>
  rows.filter((r) => r.status === "paid").reduce((sum, r) => sum + r.amount_cents, 0);
// Mike Dec 21 2026: a group gift needs at least 2 PEOPLE. One person
// alone must not create + pay + finish it. Count distinct paid
// contributor cell numbers (same person chipping twice is still 1).
const paidContributorKeys = (rows: any[]) => new Set(rows
  .filter((r) => r.status === "paid")
  .map((r) => digits(r.contributor_phone) || clean(r.contributor_name, 60).toLowerCase())
  .filter(Boolean));
const GROUP_NEEDS_TWO =
  "A group gift needs at least 2 people. Enter an amount less than the " +
  "gift amount. Please share the link and invite another person to chip in.";

async function emailGroup(group: any, headline: string, extra = "") {
  if (!RESEND_API_KEY || !GIFT_NOTIFY_EMAILS.length) return;
  const marker = `${headline}:${group.public_code}:${extra}`;
  const { data: prior } = await db.from("kiosk_audit").select("id")
    .eq("event", "gift-staff-email").eq("rate_key", `gift-email:${marker}`).limit(1);
  if (prior?.length) return;
  const esc = (v: unknown) => clean(v, 300).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const rows = await groupRows(group.id);
  const lines = rows.map((r: any) =>
    `${r.contributor_name} ${money(r.amount_cents)} ${methodLabel(r.payment_method)} ${r.status}`).join("<br>");
  try {
    const r = await fetchTimeout("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: GIFT_EMAIL_FROM, to: GIFT_NOTIFY_EMAILS,
        subject: `Group gift ${group.public_code} for ${clean(group.recipient_name, 60)} — ${headline}`,
        html: `<h2>${esc(headline)}</h2><p><b>${esc(group.title)}</b> · goal ${money(group.goal_cents)}` +
          ` · collected ${money(groupCollected(rows))} · organizer ${esc(group.organizer_name)} ${esc(group.organizer_phone)}` +
          `<br>Recipient ${esc(group.recipient_name)} ${esc(group.recipient_phone)}</p><p>${lines}</p>` +
          `<p>Staff page: ${TEMP_GIFT_PAGE_URL}staff.html</p>`,
      }),
    });
    if (!r.ok) throw new Error(`resend ${r.status}`);
    await audit("gift-staff-email", `gift-email:${marker}`, { to: GIFT_NOTIFY_EMAILS.length });
  } catch (e) {
    console.error("gift-money group email failed", group.public_code, String(e).slice(0, 200));
  }
}

// Deposit collected total exactly once. Atomic status claim is the
// lock; final_order_id makes a second deposit impossible.
async function completeGroup(groupId: string, closedBy: string): Promise<void> {
  const { data: group } = await db.from("gift_groups").select("*").eq("id", groupId).maybeSingle();
  if (!group || group.status !== "open" || group.archived_at) return;
  const rows = await groupRows(groupId);
  const collected = groupCollected(rows);
  // Auto-complete (goal/deadline) requires >=2 paid people. Staff
  // Close Now (closedBy = staff name) may still deposit collected.
  if ((closedBy === "goal" || closedBy === "deadline") &&
      paidContributorKeys(rows).size < 2) return;
  if (collected < groupMinChipCents(group.goal_cents)) {
    if (closedBy !== "goal") {
      await db.from("gift_groups").update({ status: "expired", closed_by: closedBy,
        completed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", groupId).eq("status", "open");
      await emailGroup(group, "Group gift ended — nothing collected, no deposit");
      await emailOrganizerFinished(group, "expired", collected, closedBy);
    }
    return;
  }
  const { data: claimed } = await db.from("gift_groups")
    .update({ status: "completing", closed_by: closedBy, updated_at: new Date().toISOString() })
    .eq("id", groupId).eq("status", "open").select("*").maybeSingle();
  if (!claimed) return;
  const paid = rows.filter((r: any) => r.status === "paid");
  // Mike Dec 23 2026: one message only (the starter's), with the
  // contributor name/amount list for the recipient text. See
  // groupTextFromList / groupOneMessage / recipientText.
  const fromName = groupTextFromList(paid) ||
    clean(`Group gift from ${[...new Set(paid.map((r: any) =>
      clean(r.contributor_name, 60)))].join(", ")}`, 240);
  const message = groupOneMessage(group, paid);
  const { data: order, error: insErr } = await db.from("gift_money_orders").insert({
    public_code: publicCode(), status: "paid", paid_at: new Date().toISOString(),
    recipient_customer_id: group.recipient_customer_id,
    recipient_name: group.recipient_name, recipient_phone: group.recipient_phone,
    recipient_phone_source: group.recipient_phone_source,
    buyer_name: group.organizer_name, buyer_phone: group.organizer_phone,
    buyer_email: group.organizer_email, from_name: fromName, message,
    amount_cents: collected, payment_method: "group",
    payment_amount_cents: collected, fee_cents: 0,
    entered_ip: group.entered_ip ?? null,
  }).select("*").single();
  if (insErr || !order) {
    logDbError("group-final-order", insErr);
    await db.from("gift_groups").update({ status: "needs_staff",
      error: "Could not create final gift order — check before depositing by hand.",
      updated_at: new Date().toISOString() }).eq("id", groupId);
    await emailGroup(group, "Group gift NEEDS STAFF — final order failed");
    await emailOrganizerFinished(group, "needs_staff", collected, closedBy);
    return;
  }
  await db.from("gift_groups").update({ final_order_id: order.id,
    updated_at: new Date().toISOString() }).eq("id", groupId);
  await audit("gift-group-completed", `gift:${group.public_code}`,
    { collected, goal: group.goal_cents, closedBy, order: order.public_code });
  await fulfilOrder(order.id);
  const { data: after } = await db.from("gift_money_orders").select("status").eq("id", order.id).maybeSingle();
  await db.from("gift_groups").update({
    status: after?.status === "fulfilled" ? "completed" : "needs_staff",
    completed_at: new Date().toISOString(),
    error: after?.status === "fulfilled" ? null
      : `Final gift ${order.public_code} is ${after?.status} — retry it on the staff page.`,
    updated_at: new Date().toISOString(),
  }).eq("id", groupId);
  await emailGroup(group, after?.status === "fulfilled"
    ? "Group gift complete — money added, text queued"
    : "Group gift NEEDS STAFF — deposit did not finish");
  await emailOrganizerFinished(group,
    after?.status === "fulfilled" ? "completed" : "needs_staff", collected, closedBy);
}

async function maybeCompleteGroup(groupId: string) {
  const { data: group } = await db.from("gift_groups").select("*").eq("id", groupId).maybeSingle();
  if (!group || group.status !== "open" || group.archived_at) return;
  const collected = groupCollected(await groupRows(groupId));
  if (collected >= group.goal_cents) await completeGroup(groupId, "goal");
  else if (new Date(group.deadline_at).getTime() < Date.now())
    await completeGroup(groupId, "deadline");
}

// Reserved = chips already started: claimed manual (Venmo/Zelle
// waiting for staff) always, unpaid card/manual pending <70 min.
// The viewer's own unpaid pending chip never reserves against
// themselves (Mike Dec 23 2026: own $90 retry said "Only $10 left"
// on a $0/$100 group while the page showed $25-$90 buttons).
const groupReservedCents = (rows: any[], excludePhone = "") =>
  rows.filter((r: any) =>
    r.status === "manual_pending" ||
    (r.status === "pending_payment" &&
      Date.now() - new Date(r.created_at).getTime() < 70 * 60_000 &&
      !(excludePhone && digits(r.contributor_phone) === excludePhone)))
    .reduce((sum: number, r: any) => sum + r.amount_cents, 0);

const groupPublicView = (group: any, rows: any[], viewerPhone = "") => {
  const collected = groupCollected(rows);
  const reservedCents = groupReservedCents(rows, viewerPhone);
  const availableCents = Math.max(0,
    group.goal_cents - collected - reservedCents);
  const parts = clean(group.recipient_name, 80).split(" ");
  return {
    ok: true, code: group.public_code, status: group.status, title: group.title,
    archived: !!group.archived_at,
    recipientFirstName: parts[0] || "",
    recipientDisplay: parts[0] + (parts[1] ? ` ${parts[1][0]}.` : ""),
    organizerName: group.organizer_name,
    organizerMessage: cleanMessage(group.organizer_message, 240) ||
      groupOneMessage(group, rows), // legacy groups: starter chip message
    goalCents: group.goal_cents, goal: money(group.goal_cents),
    collectedCents: collected, collected: money(collected),
    remainingCents: Math.max(0, group.goal_cents - collected),
    remaining: money(Math.max(0, group.goal_cents - collected)),
    reservedCents, availableCents, available: money(availableCents),
    deadlineAt: group.deadline_at,
    // Mike Dec 23 2026: show how much from who, and if a payment
    // is pending show that. Pending = claimed Venmo/Zelle waiting
    // for staff, or a card/manual chip started in the last 70 min
    // (same window that reserves). Stale/expired chips stay hidden.
    // Name + amount + status only — no phone/email/method.
    contributors: rows.filter((r) => r.status === "paid" ||
      r.status === "manual_pending" ||
      (r.status === "pending_payment" &&
        Date.now() - new Date(r.created_at).getTime() < 70 * 60_000))
      .map((r) => ({
        name: r.contributor_name, amount: money(r.amount_cents),
        amountCents: r.amount_cents, message: "",
        status: r.status === "paid" ? "paid" : "pending",
        pending: r.status !== "paid",
      })),
    pendingCount: rows.filter((r) => r.status === "manual_pending" ||
      (r.status === "pending_payment" &&
        Date.now() - new Date(r.created_at).getTime() < 70 * 60_000)).length,
    paidContributorCount: paidContributorKeys(rows).size,
    needsSecondPerson: group.status === "open" && paidContributorKeys(rows).size < 2,
  };
};

async function loadGroup(code: string) {
  if (!/^GG-[A-Z0-9]{8}$/.test(code)) return null;
  const { data } = await db.from("gift_groups").select("*")
    .eq("public_code", code).maybeSingle();
  return data ?? null;
}

async function groupCreate(req: Request, b: any, ip: string) {
  const organizerName = clean(b.organizerName, 100);
  const organizerPhone = digits(b.organizerPhone);
  const organizerEmail = clean(b.organizerEmail, 200);
  const title = cleanMessage(b.title, 100) || "Group Gift";
  const organizerMessage = cleanMessage(b.organizerMessage, 240);
  const goalCents = Math.round(Number(b.goalCents) || 0);
  if (!organizerName || organizerPhone.length !== 10)
    return fail(req, "Please enter your name and your 10-digit cell number.");
  if (organizerEmail && !isEmail(organizerEmail))
    return fail(req, "Please check your email, or leave it blank.");
  if (goalCents < GROUP_MIN_GOAL || goalCents > GROUP_MAX_GOAL)
    return fail(req, `Please pick a goal from ${money(GROUP_MIN_GOAL)} to ${money(GROUP_MAX_GOAL)}.`);
  if (b.confirmRecipient !== true)
    return fail(req, "Please check the box that this is the right customer.");
  let deadline = b.deadline ? new Date(clean(b.deadline, 40)) : new Date(Date.now() + 14 * 86400_000);
  if (isNaN(deadline.getTime()) || deadline.getTime() < Date.now() + 3600_000)
    return fail(req, "Please pick a finish date in the future.");
  if (deadline.getTime() > Date.now() + 60 * 86400_000)
    deadline = new Date(Date.now() + 60 * 86400_000);
  const [rlIp, rlPhone] = await Promise.all([
    rateLimited(`gift-group-create:${ip}`, 10),
    rateLimited(`gift-group-create:${organizerPhone}`, 5)]);
  if (rlIp || rlPhone) return fail(req, "Too many tries. Please wait a little, or call the store.", 429);
  const token = clean(b.selectionToken, 80);
  const sel = await resolveSelectionToken(token);
  if (!sel) return fail(req, SEARCH_EXPIRED_MSG, 410);
  let recipientPhone = digits(sel.recipient_phone);
  let phoneSource = "lightspeed";
  if (recipientPhone.length !== 10) {
    recipientPhone = digits(b.recipientCell); phoneSource = "buyer";
    if (recipientPhone.length !== 10)
      return fail(req, "We do not have a cell number for this customer. Please enter their cell number so we can text them.");
  }
  if (b.confirmDuplicateGroup !== true) {
    const { data: openGroups } = await db.from("gift_groups").select("id")
      .eq("recipient_customer_id", sel.customer_id).eq("status", "open")
      .is("archived_at", null).limit(1);
    if (openGroups?.length)
      return json(req, { ok: false, duplicateGroupWarning: true,
        error: "There may already be an open group gift for this friend. " +
          "Please check with them first so gifts do not get split into two groups. " +
          "Tap Create again only if you are sure you want a separate group." }, 409);
  }
  if (await recipientVelocityExceeded(sel.customer_id, goalCents))
    return fail(req, "This customer has received a lot of gift certificates today. Please call Baby Central at 718-372-2229 and we will help.", 429);
  const code = groupCode();
  const { data: group, error: insErr } = await db.from("gift_groups").insert({
    public_code: code, recipient_customer_id: sel.customer_id,
    recipient_name: sel.recipient_name, recipient_phone: recipientPhone,
    recipient_phone_source: phoneSource, organizer_name: organizerName,
    organizer_phone: organizerPhone, organizer_email: organizerEmail || null,
    title, organizer_message: organizerMessage,
    goal_cents: goalCents, deadline_at: deadline.toISOString(),
    entered_ip: enteredIp(ip),
  }).select("*").single();
  if (insErr || !group) { logDbError("group-insert", insErr); return fail(req, GENERIC, 500); }
  await db.from("gift_search_tokens").update({ used_at: new Date().toISOString() }).eq("token", token);
  await audit("gift-group-created", `gift:${code}`, { goalCents });
  await emailGroup(group, "Group gift started (hidden link)");
  await emailOrganizerCreated(group);
  return json(req, { ok: true, code, sharePath: `group.html?g=${code}`,
    ...groupPublicView(group, []) });
}

// Mistake-button carry-over (Mike Dec 21 2026): a chip-in visitor who
// arrived by shared group link has no search/selection token, so
// "give by yourself" used to drop them back at search. Mint a fresh
// single-use selection token for the SAME group recipient so send.html
// opens pre-picked. Anyone holding the group link can already chip in
// to this recipient; this only lets them give to that same person
// alone. No phone/name beyond what group-view already shows.
async function groupSingleToken(req: Request, b: any, ip: string) {
  if (await rateLimited(`gift-group-single-token:${ip}`, 20))
    return fail(req, GENERIC, 429);
  const group = await loadGroup(clean(b.code, 20).toUpperCase());
  if (!group) return fail(req, "Group gift not found.", 404);
  const token = crypto.randomUUID();
  const { error } = await db.from("gift_search_tokens").insert({
    token, customer_id: String(group.recipient_customer_id),
    recipient_name: group.recipient_name,
    recipient_phone: group.recipient_phone,
    expires_at: new Date(Date.now() + TOKEN_TTL_MS).toISOString(),
  });
  if (error) { logDbError("group-single-token", error); return fail(req, GENERIC, 500); }
  return json(req, { ok: true, selectionToken: token });
}

async function groupView(req: Request, b: any, ip: string) {
  if (await rateLimited(`gift-group-view:${ip}`, 120)) return fail(req, GENERIC, 429);
  const group = await loadGroup(clean(b.code, 20).toUpperCase());
  if (!group) return fail(req, "Group gift not found.", 404);
  await maybeCompleteGroup(group.id); // deadline deposits what's collected
  const { data: fresh } = await db.from("gift_groups").select("*").eq("id", group.id).maybeSingle();
  const viewerPhone = digits(b.contributorPhone);
  return json(req, groupPublicView(fresh ?? group, await groupRows(group.id),
    viewerPhone.length === 10 ? viewerPhone : ""));
}

async function groupChip(req: Request, b: any, ip: string) {
  const method = clean(b.paymentMethod, 20).toLowerCase();
  if (!["stripe", ...MANUAL_METHODS].includes(method)) return fail(req, GENERIC, 400);
  const name = clean(b.contributorName, 100);
  const phone = digits(b.contributorPhone);
  const email = clean(b.contributorEmail, 200);
  // Mike Dec 23 2026: chip-in contributors cannot add or change
  // the message — only the organizer's message counts. Ignore any
  // message an old cached page still sends.
  const message = "";
  const amountCents = Math.round(Number(b.amountCents) || 0);
  if (!name || phone.length !== 10)
    return fail(req, "Please enter your name and your 10-digit cell number.");
  if (email && !isEmail(email)) return fail(req, "Please check your email, or leave it blank.");
  const group = await loadGroup(clean(b.code, 20).toUpperCase());
  if (!group) return fail(req, "Group gift not found.", 404);
  if (group.archived_at)
    return fail(req, "This group gift is closed and cannot take chip-ins. Please call Baby Central at 718-372-2229.", 409);
  await maybeCompleteGroup(group.id);
  const { data: fresh } = await db.from("gift_groups").select("*").eq("id", group.id).maybeSingle();
  if (!fresh || fresh.archived_at)
    return fail(req, "This group gift is closed and cannot take chip-ins. Please call Baby Central at 718-372-2229.", 409);
  if (fresh.status !== "open")
    return fail(req, "This group gift is already complete. Thank you!");
  if (amountCents < groupMinChipCents(fresh.goal_cents))
    return fail(req, `Please chip in ${money(groupMinChipCents(fresh.goal_cents))} or more.`);
  const rows = await groupRows(group.id);
  // Reserve room for chips already started (card <70 min, manual
  // pending) so two people cannot overfund past the goal — except
  // this same person's own unpaid chip, which the new chip
  // supersedes below instead of reserving against themselves.
  const reserved = groupReservedCents(rows, phone);
  const remaining = fresh.goal_cents - groupCollected(rows) - reserved;
  if (remaining <= 0) { await completeGroup(group.id, "goal");
    return fail(req, "This group gift just reached its goal. Thank you!"); }
  if (remaining <= 0)
    return fail(req, "Other chip-ins are being checked right now. Please try again in a little while, or call the store.");
  // One person alone cannot fill the whole goal: if this chip would
  // reach (or pass) the goal and paid people + this person would still
  // be <2, stop before taking money. Leave at least the $10 minimum
  // chip for a second person. Check this before the over-remaining
  // message so a full-amount attempt gets the plain two-people wording.
  const paidKeys = paidContributorKeys(rows);
  const wouldBePeople = new Set([...paidKeys, phone]).size;
  if (groupCollected(rows) + amountCents >= fresh.goal_cents && wouldBePeople < 2) {
    const maxAlone = remaining - groupMinChipCents(fresh.goal_cents);
    return fail(req, maxAlone >= groupMinChipCents(fresh.goal_cents)
      ? `${GROUP_NEEDS_TWO} You can chip in up to ${money(maxAlone)} now and leave at least ${money(groupMinChipCents(fresh.goal_cents))} for another person.`
      : GROUP_NEEDS_TWO);
  }
  if (amountCents > remaining)
    return fail(req, `Only ${money(remaining)} is left to reach the goal. Please chip in ${money(remaining)} or less.`);
  const [rlIp, rlPhone] = await Promise.all([
    rateLimited(`gift-group-chip:${ip}`, 20),
    rateLimited(`gift-group-chip:${phone}`, 10)]);
  if (rlIp || rlPhone) return fail(req, "Too many tries. Please wait a little, or call the store.", 429);
  // Supersede this phone's unpaid chips on this group (abandoned
  // card box / payment-method switch). Claimed manual_pending and
  // paid chips are never touched. A late payment on a superseded
  // chip is flagged refund_flagged by the webhook, never ignored.
  const { data: superseded } = await db.from("gift_group_contributions")
    .update({ status: "expired", updated_at: new Date().toISOString(),
      error: "Superseded by a new chip-in from the same cell." })
    .eq("group_id", group.id).eq("contributor_phone", phone)
    .eq("status", "pending_payment").select("id");
  if (superseded?.length)
    await audit("gift-group-chip-superseded", `gift:${group.public_code}`,
      { phone, count: superseded.length });
  const code = contribCode();
  const paymentAmountCents = manualPaymentCents(method, amountCents);
  const { data: contrib, error: insErr } = await db.from("gift_group_contributions").insert({
    group_id: group.id, public_code: code, contributor_name: name,
    contributor_phone: phone, contributor_email: email || null, message,
    amount_cents: amountCents, payment_method: method,
    payment_amount_cents: paymentAmountCents,
    fee_cents: paymentAmountCents - amountCents,
    entered_ip: enteredIp(ip),
  }).select("*").single();
  if (insErr || !contrib) { logDbError("group-chip-insert", insErr); return fail(req, GENERIC, 500); }
  await audit("gift-group-chip-created", `gift:${group.public_code}`,
    { method, amountCents, contrib: code });
  if (method !== "stripe")
    return json(req, { ok: true, code, groupCode: group.public_code,
      status: "pending_payment", paymentMethod: method,
      amount: money(amountCents), paymentAmount: money(paymentAmountCents),
      fee: money(paymentAmountCents - amountCents) });
  // Embedded card on group.html (Mike Dec 23 2026), same as single
  // gift: PaymentIntent + Payment Element, no Stripe hosted page,
  // no email required. Webhook payment_intent.succeeded counts it.
  if (!STRIPE_SECRET_KEY || !STRIPE_PUBLISHABLE_KEY)
    return fail(req, CARD_UNAVAILABLE, 503);
  try {
    const intent = await makePaymentIntent({
      amountCents, buyerName: name, buyerPhone: phone, buyerEmail: email,
      description: `Baby Central group gift ${group.public_code} chip ${code} from ${name}`,
      idempotencyKey: `gift-group-pi-${contrib.id}`,
      customerKey: `gift-group-customer-${contrib.id}`,
      metadata: { group_contribution_id: contrib.id,
        group_code: group.public_code, public_code: code },
    });
    await db.from("gift_group_contributions").update({
      stripe_payment_intent: clean(intent.id, 120),
      updated_at: new Date().toISOString(),
    }).eq("id", contrib.id);
    return json(req, { ok: true, code, groupCode: group.public_code,
      amount: money(amountCents), clientSecret: intent.client_secret,
      publishableKey: STRIPE_PUBLISHABLE_KEY });
  } catch (e) {
    console.error("gift-money group payment_intent create failed", code,
      String(e).slice(0, 200));
    await audit("gift-group-pi-failed", `gift:${group.public_code}`,
      { amountCents, contrib: code });
    return fail(req, CARD_UNAVAILABLE, 502);
  }
}

// Venmo/Zelle chip: I Paid only queues it for staff, no money yet.
async function groupManualClaim(req: Request, b: any, ip: string) {
  if (await rateLimited(`gift-group-claim:${ip}`, 20)) return fail(req, GENERIC, 429);
  const code = clean(b.code, 20).toUpperCase();
  const phone = digits(b.contributorPhone);
  if (!/^GC-[A-Z0-9]{6}$/.test(code) || phone.length !== 10) return fail(req, GENERIC, 400);
  const { data: contrib } = await db.from("gift_group_contributions").select("*")
    .eq("public_code", code).maybeSingle();
  if (!contrib || contrib.contributor_phone !== phone ||
      !MANUAL_METHODS.includes(contrib.payment_method))
    return fail(req, "Chip-in not found.", 404);
  if (contrib.status === "manual_pending")
    return json(req, { ok: true, code, status: "manual_pending", already: true });
  if (contrib.status !== "pending_payment")
    return fail(req, `This chip-in is already ${contrib.status}. Please call the store.`);
  const { data: claimGroup } = await db.from("gift_groups").select("*").eq("id", contrib.group_id).maybeSingle();
  if (!claimGroup || claimGroup.archived_at)
    return fail(req, "This group gift is closed and cannot take chip-ins. Please call Baby Central at 718-372-2229.", 409);
  const { data: claimed } = await db.from("gift_group_contributions").update({
    status: "manual_pending", manual_claimed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq("id", contrib.id).eq("status", "pending_payment").select("*").maybeSingle();
  if (!claimed) return fail(req, "Please try again, or call the store.", 409);
  const { data: group } = await db.from("gift_groups").select("*").eq("id", contrib.group_id).maybeSingle();
  if (group) await emailGroup(group,
    `PENDING — CHECK ${methodLabel(claimed.payment_method).toUpperCase()} chip-in ${code} before counting it`, code);
  if (group) await emailManualAck({ to: claimed.contributor_email,
    name: claimed.contributor_name, code, method: claimed.payment_method,
    giftCents: claimed.amount_cents,
    paymentCents: claimed.payment_amount_cents ?? claimed.amount_cents,
    recipientName: group.recipient_name, group: true });
  return json(req, { ok: true, code, status: "manual_pending",
    paymentMethod: claimed.payment_method, amount: money(claimed.amount_cents),
    paymentAmount: money(claimed.payment_amount_cents ?? claimed.amount_cents) });
}

// ---------- staff: group gifts ----------
async function staffGroups(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  // No shared gift-staff IP rate limit (an): signed-in staff only.
  // loadAll audits burned 3 counts/load toward 120/hr, blanking all boxes.
  const showArchived = b.showArchived === true;
  let query = db.from("gift_groups").select("*")
    .order("created_at", { ascending: false }).limit(50);
  if (!showArchived) query = query.is("archived_at", null);
  const { data: groups, error } = await query;
  if (error) { logDbError("staff-groups", error); return fail(req, GENERIC, 500); }
  const out = [];
  for (const g of groups ?? []) {
    const rows = await groupRows(g.id);
    out.push({
      id: g.id, code: g.public_code, status: g.status, title: g.title,
      recipientName: g.recipient_name, recipientPhone: g.recipient_phone,
      organizerName: g.organizer_name, organizerPhone: g.organizer_phone,
      goal: money(g.goal_cents), collected: money(groupCollected(rows)),
      deadlineAt: g.deadline_at, error: g.error, createdAt: g.created_at,
      ...enteredIpView(g.entered_ip),
      finalOrderId: g.final_order_id,
      archived: !!g.archived_at, archivedAt: g.archived_at ?? null,
      archivedBy: g.archived_by ?? null,
      contributions: rows.map((r: any) => ({
        id: r.id, code: r.public_code, status: r.status, name: r.contributor_name,
        email: r.contributor_email ?? null, hasEmail: !!r.contributor_email,
        phone: r.contributor_phone, message: r.message,
        amount: money(r.amount_cents), paymentMethod: r.payment_method,
        paymentAmount: money(r.payment_amount_cents ?? r.amount_cents),
        fee: money(r.fee_cents ?? 0), confirmedBy: r.manual_confirmed_by,
        ...enteredIpView(r.entered_ip),
        lastCheckedBy: r.manual_last_checked_by, error: r.error,
      })),
    });
  }
  await enrichEnteredGeo(out.flatMap((g: any) => [g, ...g.contributions]));
  return json(req, { ok: true, groups: out });
}

async function staffGroupAction(req: Request, b: any, ip: string, action: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  if (action === "staff-group-archive" || action === "staff-group-unarchive") {
    // Archive rule (Mike Dec 22 2026): a $0 group can archive/hide;
    // collected >$0 with no deposit yet CANNOT archive (pending
    // deposit always shows, e.g. Muriel $150/$225); deposited /
    // completed can archive. Archiving also blocks new chip-ins.
    const archiving = action === "staff-group-archive";
    const gid = clean(b.groupId, 60);
    const { data: group } = await db.from("gift_groups").select("*").eq("id", gid).maybeSingle();
    if (!group) return fail(req, "Group gift not found.", 404);
    if (archiving && group.archived_at)
      return json(req, { ok: true, message: "Already archived." });
    if (!archiving && !group.archived_at)
      return json(req, { ok: true, message: "Not archived." });
    if (archiving) {
      const collected = groupCollected(await groupRows(gid));
      const deposited = group.status === "completed" && !!group.final_order_id;
      if (collected > 0 && !deposited)
        return fail(req, `Pending deposit — cannot archive. This group has ${money(collected)} ` +
          "collected and the deposit was not made yet. Close/deposit it first, then archive.", 409);
    }
    let q = db.from("gift_groups").update({
      archived_at: archiving ? new Date().toISOString() : null,
      archived_by: archiving ? staff.name : null,
      updated_at: new Date().toISOString(),
    }).eq("id", gid).eq("status", group.status);
    q = archiving ? q.is("archived_at", null) : q.eq("archived_at", group.archived_at);
    const { data: updated, error } = await q.select("id").maybeSingle();
    if (!error && !updated)
      return fail(req, "This group just changed. Load group gifts again and retry.", 409);
    if (error) { logDbError(action, error); return fail(req, GENERIC, 500); }
    await audit(archiving ? "gift-group-archived" : "gift-group-unarchived",
      `gift:${group.public_code}`, { by: staff.name, status: group.status });
    return json(req, { ok: true, message: archiving
      ? "Archived. Hidden unless Show archived groups is on, and it cannot take chip-ins."
      : "Moved back to the group list." });
  }
  if (action === "staff-group-close") {
    const gid = clean(b.groupId, 60);
    const { data: group } = await db.from("gift_groups").select("*").eq("id", gid).maybeSingle();
    if (!group) return fail(req, "Group gift not found.", 404);
    if (group.archived_at)
      return fail(req, "This group is archived. Unarchive it first.");
    if (group.status !== "open")
      return fail(req, `Nothing to close — status is ${group.status}.`);
    await audit("gift-group-staff-close", `gift:${group.public_code}`, { by: staff.name });
    // Mike Dec 20 2026: Close Now appeared to do nothing. Never let a
    // close fail silently: any throw is logged, the group is marked
    // needs_staff (unless it already completed), and staff get a
    // clear message instead of a generic error.
    try {
      await completeGroup(gid, staff.name);
    } catch (e) {
      console.error("gift-money staff-group-close failed", group.public_code,
        String(e).slice(0, 300));
      const { data: cur } = await db.from("gift_groups").select("status")
        .eq("id", gid).maybeSingle();
      if (cur && cur.status !== "completed" && cur.status !== "expired")
        await db.from("gift_groups").update({ status: "needs_staff",
          error: "Close Now did not finish — check before depositing by hand.",
          updated_at: new Date().toISOString() }).eq("id", gid);
      return fail(req, "Close did not finish. The group is marked Needs staff — " +
        "check the final gift on this page before depositing by hand.", 500);
    }
    const { data: after } = await db.from("gift_groups").select("*").eq("id", gid).maybeSingle();
    return json(req, { ok: true, message: after?.status === "completed"
      ? "Closed — collected money is in the account, text queued."
      : after?.status === "expired" ? "Closed — nothing collected, no deposit."
      : after?.status === "completing"
        ? "Closing — deposit is still adding. Load group gifts again in a minute."
        : "Closed, but deposit needs help. See the error." });
  }
  const cid = clean(b.contributionId, 60);
  const { data: contrib } = await db.from("gift_group_contributions").select("*")
    .eq("id", cid).maybeSingle();
  if (!contrib) return fail(req, "Chip-in not found.", 404);
  if (action === "staff-group-resend-receipt") {
    if (contrib.status !== "paid")
      return fail(req, "Receipt can be sent only after the chip-in payment is confirmed.");
    const enteredEmail = clean(b.contributorEmail, 200);
    if (enteredEmail && !isEmail(enteredEmail))
      return fail(req, "Please check that email address.");
    const receiptEmail = enteredEmail || contrib.contributor_email;
    if (!receiptEmail)
      return fail(req, "No contributor email was entered for this chip-in. Enter the customer's email to send the receipt.");
    if (enteredEmail && enteredEmail !== contrib.contributor_email)
      await db.from("gift_group_contributions").update({
        contributor_email: enteredEmail, updated_at: new Date().toISOString(),
      }).eq("id", cid);
    const sent = await emailGroupBuyerReceipt(
      { ...contrib, contributor_email: receiptEmail }, undefined, true);
    await audit("gift-receipt-resend-staff", `gift:${contrib.public_code}`, { by: staff.name, sent });
    return sent ? json(req, { ok: true, message: "Receipt resent to " + receiptEmail + "." })
      : fail(req, "Receipt did not send. Staff were emailed about it.", 502);
  }
  if (action === "staff-group-confirm") {
    const { data: cgroup } = await db.from("gift_groups").select("*")
      .eq("id", contrib.group_id).maybeSingle();
    if (cgroup?.archived_at)
      return fail(req, "This group is archived and cannot take chip-ins. Unarchive it first.");
    if (contrib.status !== "manual_pending" || !MANUAL_METHODS.includes(contrib.payment_method))
      return fail(req, `Nothing to confirm — status is ${contrib.status}.`);
    const { data: claimed } = await db.from("gift_group_contributions").update({
      status: "paid", paid_at: new Date().toISOString(),
      manual_confirmed_at: new Date().toISOString(), manual_confirmed_by: staff.name,
      error: null, updated_at: new Date().toISOString(),
    }).eq("id", cid).eq("status", "manual_pending").select("*").maybeSingle();
    if (!claimed) return fail(req, "Already confirmed by someone else.", 409);
    await audit("gift-group-chip-confirmed", `gift:${contrib.public_code}`,
      { by: staff.name, method: contrib.payment_method });
    await emailGroupBuyerReceipt(claimed, cgroup);
    if (cgroup) await emailOrganizerProgress(cgroup, claimed);
    await maybeCompleteGroup(contrib.group_id);
    const { data: group } = await db.from("gift_groups").select("*")
      .eq("id", contrib.group_id).maybeSingle();
    return json(req, { ok: true, message: group?.status === "completed"
      ? "Payment counted — goal reached, money added, text queued."
      : "Payment counted toward the group gift." });
  }
  if (action === "staff-group-cancel") {
    if (!["pending_payment", "manual_pending"].includes(contrib.status))
      return fail(req, `Cannot cancel — status is ${contrib.status}.`);
    const { error } = await db.from("gift_group_contributions").update({
      status: "cancelled", error: `Cancelled by ${staff.name} — payment not received.`,
      updated_at: new Date().toISOString(),
    }).eq("id", cid).in("status", ["pending_payment", "manual_pending"]);
    if (error) { logDbError(action, error); return fail(req, GENERIC, 500); }
    await audit("gift-group-chip-cancelled", `gift:${contrib.public_code}`, { by: staff.name });
    await emailPaymentNotSeen({ to: contrib.contributor_email, code: contrib.public_code,
      method: contrib.payment_method,
      paymentCents: contrib.payment_amount_cents ?? contrib.amount_cents,
      checkedAt: new Date().toISOString(), group: true, cancelled: true });
    return json(req, { ok: true, message: "Chip-in cancelled. That amount is open for someone else." });
  }
  if (action === "staff-group-not-seen") {
    if (contrib.status !== "manual_pending")
      return fail(req, `Nothing pending — status is ${contrib.status}.`);
    const checkedAt = new Date().toISOString();
    const { error } = await db.from("gift_group_contributions").update({
      manual_last_checked_at: checkedAt, manual_last_checked_by: staff.name,
      error: `${methodLabel(contrib.payment_method)} payment not seen yet — checked by ${staff.name}. Do not count it until it shows.`,
      updated_at: new Date().toISOString(),
    }).eq("id", cid).eq("status", "manual_pending");
    if (error) { logDbError(action, error); return fail(req, GENERIC, 500); }
    await emailPaymentNotSeen({ to: contrib.contributor_email, code: contrib.public_code,
      method: contrib.payment_method,
      paymentCents: contrib.payment_amount_cents ?? contrib.amount_cents,
      checkedAt, group: true });
    return json(req, { ok: true, message: "Marked not seen yet. It stays pending — not counted." });
  }
  return fail(req, GENERIC, 400);
}

// ---------- Stripe webhook ----------
async function stripeWebhook(req: Request) {
  const raw = await req.text();
  const sigHeader = req.headers.get("stripe-signature") ?? "";
  const parts = Object.fromEntries(sigHeader.split(",").map((p) => {
    const i = p.indexOf("="); return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
  }));
  if (!STRIPE_WEBHOOK_SECRET || !parts.t || !parts.v1)
    return new Response("bad signature", { status: 400 });
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300)
    return new Response("stale", { status: 400 });
  const expected = await hmacHex(STRIPE_WEBHOOK_SECRET, `${parts.t}.${raw}`);
  if (!timingSafeEq(expected, parts.v1))
    return new Response("bad signature", { status: 400 });
  const event = JSON.parse(raw);
  const obj = event?.data?.object ?? {};
  const contribId = clean(obj?.metadata?.group_contribution_id, 60);
  const orderId = contribId ? "" : clean(obj?.metadata?.order_id ?? obj?.client_reference_id, 60);
  // Idempotency: first delivery inserts, duplicates stop here.
  const { error: evErr } = await db.from("gift_money_events").insert({
    event_id: clean(event.id, 80), event_type: clean(event.type, 80),
    order_id: /^[0-9a-f-]{36}$/.test(orderId) ? orderId : null, // group chips: no order yet
  });
  if (evErr) {
    if (String(evErr.code) === "23505") return new Response("duplicate", { status: 200 });
    logDbError("event-insert", evErr);
    return new Response("db error", { status: 500 }); // Stripe retries
  }
  if (event.type === "checkout.session.completed" && obj.payment_status === "paid" && contribId) {
    const { data: contrib } = await db.from("gift_group_contributions").select("*")
      .eq("id", contribId).maybeSingle();
    if (contrib && ["pending_payment", "expired", "cancelled"].includes(contrib.status)) {
      if (contrib.status !== "pending_payment" ||
          Number(obj.amount_total) !== contrib.amount_cents) {
        await db.from("gift_group_contributions").update({
          status: "refund_flagged",
          error: `Stripe amount ${obj.amount_total} != chip ${contrib.amount_cents} — do not count, check with staff.`,
          updated_at: new Date().toISOString(),
        }).eq("id", contrib.id);
        const { data: mgrp } = await db.from("gift_groups").select("*")
          .eq("id", contrib.group_id).maybeSingle();
        if (mgrp) await emailGroup(mgrp,
          "NEEDS STAFF — card amount mismatch on chip-in, do not count it", contrib.public_code);
        await emailRefundNotice({ to: contrib.contributor_email, code: contrib.public_code,
          amountCents: contrib.amount_cents, kind: "refund", group: true });
      } else {
        const { data: paidContrib } = await db.from("gift_group_contributions").update({
          status: "paid", paid_at: new Date().toISOString(),
          stripe_session_id: clean(obj.id, 120),
          stripe_payment_intent: clean(obj.payment_intent, 120),
          contributor_email: contrib.contributor_email || clean(obj.customer_details?.email, 200) || null,
          updated_at: new Date().toISOString(),
        }).eq("id", contrib.id).eq("status", "pending_payment").select("*").maybeSingle();
        if (paidContrib) {
          await emailGroupBuyerReceipt(paidContrib);
          const { data: pgrp } = await db.from("gift_groups").select("*")
            .eq("id", contrib.group_id).maybeSingle();
          if (pgrp) await emailOrganizerProgress(pgrp, paidContrib);
        }
        await maybeCompleteGroup(contrib.group_id);
      }
    }
  } else if (event.type === "checkout.session.completed" && obj.payment_status === "paid" && orderId) {
    const { data: order } = await db.from("gift_money_orders").select("*").eq("id", orderId).maybeSingle();
    if (order && order.status === "pending_payment") {
      if (Number(obj.amount_total) !== order.amount_cents) {
        await db.from("gift_money_orders").update({
          status: "needs_staff", archived_at: null, archived_by: null,
          error: `Stripe amount ${obj.amount_total} != order ${order.amount_cents}`,
          updated_at: new Date().toISOString(),
        }).eq("id", order.id);
        await emailStaff({ ...order, status: "needs_staff",
          error: `Card payment amount ${money(Number(obj.amount_total) || 0)} does not match gift ${money(order.amount_cents)}. Check before adding money.` },
          "NEEDS STAFF — card amount mismatch");
      } else {
        await db.from("gift_money_orders").update({
          status: "paid", paid_at: new Date().toISOString(),
          archived_at: null, archived_by: null,
          stripe_session_id: clean(obj.id, 120),
          stripe_payment_intent: clean(obj.payment_intent, 120),
          stripe_event_id: clean(event.id, 80),
          buyer_email: order.buyer_email || clean(obj.customer_details?.email, 200) || null,
          updated_at: new Date().toISOString(),
        }).eq("id", order.id);
        await fulfilOrder(order.id);
      }
    }
  } else if (event.type === "payment_intent.succeeded" && contribId) {
    // Embedded group chip-in. Hosted-Checkout chips carry a
    // stripe_session_id and are counted by checkout.session.completed
    // instead — skip those so a chip is never counted twice.
    const { data: contrib } = await db.from("gift_group_contributions")
      .select("*").eq("id", contribId).maybeSingle();
    if (contrib && ["pending_payment", "expired", "cancelled"].includes(contrib.status) &&
        !contrib.stripe_session_id) {
      if (contrib.status !== "pending_payment" ||
          Number(obj.amount_received ?? obj.amount) !== contrib.amount_cents) {
        await db.from("gift_group_contributions").update({
          status: "refund_flagged",
          error: `Stripe amount ${obj.amount_received ?? obj.amount} != chip ${contrib.amount_cents} — do not count, check with staff.`,
          updated_at: new Date().toISOString(),
        }).eq("id", contrib.id)
          .in("status", ["pending_payment", "expired", "cancelled"]);
        const { data: mgrp } = await db.from("gift_groups").select("*")
          .eq("id", contrib.group_id).maybeSingle();
        if (mgrp) await emailGroup(mgrp,
          "NEEDS STAFF — card amount mismatch on chip-in, do not count it", contrib.public_code);
        await emailRefundNotice({ to: contrib.contributor_email, code: contrib.public_code,
          amountCents: contrib.amount_cents, kind: "refund", group: true });
      } else {
        const { data: paidContrib } = await db.from("gift_group_contributions").update({
          status: "paid", paid_at: new Date().toISOString(),
          stripe_payment_intent: clean(obj.id, 120),
          contributor_email: contrib.contributor_email || clean(obj.receipt_email, 200) || null,
          updated_at: new Date().toISOString(),
        }).eq("id", contrib.id).eq("status", "pending_payment")
          .select("*").maybeSingle();
        if (paidContrib) {
          await emailGroupBuyerReceipt(paidContrib);
          const { data: pgrp } = await db.from("gift_groups").select("*")
            .eq("id", contrib.group_id).maybeSingle();
          if (pgrp) await emailOrganizerProgress(pgrp, paidContrib);
        }
        await maybeCompleteGroup(contrib.group_id);
      }
    }
  } else if (event.type === "payment_intent.succeeded" &&
      clean(obj?.metadata?.checkout_id, 60)) {
    // Multi-gift embedded card pay: one intent, total, many gifts.
    const checkoutId = clean(obj.metadata.checkout_id, 60);
    const { data: checkout } = await db.from("gift_checkouts").select("*")
      .eq("id", checkoutId).maybeSingle();
    if (checkout && ["pending_payment", "manual_pending"].includes(checkout.status)) {
      if (Number(obj.amount_received ?? obj.amount) !== checkout.total_cents) {
        await db.from("gift_checkouts").update({
          status: "needs_staff",
          error: `Stripe amount ${obj.amount_received ?? obj.amount} != total ${checkout.total_cents}`,
          updated_at: new Date().toISOString(),
        }).eq("id", checkout.id);
        const { data: morders } = await db.from("gift_money_orders").select("*")
          .eq("checkout_id", checkout.id);
        await emailMultiStaff({ ...checkout, status: "needs_staff" }, morders ?? [],
          "NEEDS STAFF — card amount mismatch on multi-gift checkout");
      } else {
        await completeMultiCheckout(checkout, clean(obj.id, 120));
      }
    }
  } else if (event.type === "payment_intent.succeeded" && orderId) {
    // Single embedded card pay. Hosted Checkout orders carry a
    // stripe_session_id and are fulfilled by checkout.session.completed
    // instead — skip those so money is never added twice.
    const { data: order } = await db.from("gift_money_orders").select("*")
      .eq("id", orderId).maybeSingle();
    if (order && order.status === "pending_payment" && !order.stripe_session_id) {
      if (Number(obj.amount_received ?? obj.amount) !== order.amount_cents) {
        await db.from("gift_money_orders").update({
          status: "needs_staff", archived_at: null, archived_by: null,
          error: `Stripe amount ${obj.amount_received ?? obj.amount} != order ${order.amount_cents}`,
          updated_at: new Date().toISOString(),
        }).eq("id", order.id).eq("status", "pending_payment");
        await emailStaff({ ...order, status: "needs_staff",
          error: `Card payment amount ${money(Number(obj.amount_received ?? obj.amount) || 0)} does not match gift ${money(order.amount_cents)}. Check before adding money.` },
          "NEEDS STAFF — card amount mismatch");
      } else {
        const { data: claimed } = await db.from("gift_money_orders").update({
          status: "paid", paid_at: new Date().toISOString(),
          archived_at: null, archived_by: null,
          stripe_payment_intent: clean(obj.id, 120),
          stripe_event_id: clean(event.id, 80),
          buyer_email: order.buyer_email || clean(obj.receipt_email, 200) || null,
          updated_at: new Date().toISOString(),
        }).eq("id", order.id).eq("status", "pending_payment")
          .select("*").maybeSingle();
        if (claimed) await fulfilOrder(order.id);
      }
    }
  } else if (["payment_intent.payment_failed", "payment_intent.canceled"]
      .includes(event.type)) {
    // Order/checkout stays unpaid; buyer can retry with a new card.
    await audit("gift-pi-not-paid", `gift:stripe`,
      { type: event.type, pi: clean(obj.id, 120) });
  } else if (event.type === "checkout.session.expired" && contribId) {
    await db.from("gift_group_contributions").update({
      status: "expired", updated_at: new Date().toISOString(),
    }).eq("id", contribId).eq("status", "pending_payment");
  } else if (event.type === "checkout.session.expired" && orderId) {
    await db.from("gift_money_orders").update({
      status: "expired", updated_at: new Date().toISOString(),
    }).eq("id", orderId).eq("status", "pending_payment");
  } else if (["charge.refunded", "charge.dispute.created"].includes(event.type)) {
    // Never auto-debit: the money may already be spent. Flag for staff.
    const pi = clean(obj.payment_intent, 120);
    if (pi) {
      const { data: chip } = await db.from("gift_group_contributions").select("*")
        .eq("stripe_payment_intent", pi).maybeSingle();
      if (chip) {
        await db.from("gift_group_contributions").update({
          status: "refund_flagged",
          error: `${event.type} — if the group gift already deposited, check if the money was spent before removing anything.`,
          updated_at: new Date().toISOString(),
        }).eq("id", chip.id);
        const { data: grp } = await db.from("gift_groups").select("*")
          .eq("id", chip.group_id).maybeSingle();
        if (grp) await emailGroup(grp, "Group chip refund/dispute — check before removing", chip.public_code);
        await emailRefundNotice({ to: chip.contributor_email, code: chip.public_code,
          amountCents: chip.amount_cents, kind: event.type, group: true });
      }
    }
    if (pi) await db.from("gift_money_orders").update({
      status: "refund_flagged", archived_at: null, archived_by: null,
      error: `${event.type} — check if the gift certificate money was spent before removing anything.`,
      updated_at: new Date().toISOString(),
    }).eq("stripe_payment_intent", pi);
    if (pi) await db.from("gift_checkouts").update({
      status: "refund_flagged", updated_at: new Date().toISOString(),
    }).eq("stripe_payment_intent", pi);
    await audit("gift-refund-flag", `gift:stripe`, { type: event.type });
    if (pi) {
      const { data: flagged } = await db.from("gift_money_orders").select("*")
        .eq("stripe_payment_intent", pi).maybeSingle();
      if (flagged) {
        await emailStaff(flagged, "Gift certificate refund/dispute — check before removing");
        await emailRefundNotice({ to: flagged.buyer_email, code: flagged.public_code,
          amountCents: flagged.amount_cents, kind: event.type, group: false });
      }
    }
  }
  return new Response("ok", { status: 200 });
}

// ---------- staff username/password (Mike Dec 19 2026) ----------
// Per-worker username + password, PBKDF2-SHA256 (210k rounds, random
// salt), 5 wrong tries = locked 15 minutes, session token stored
// hashed, absolute expiry 6 hours after login (no sliding renewal).
// PIN unlock is a one-time bootstrap ONLY while no staff user exists:
// Mike logs in with PIN once, creates the first admin username, and
// from then on PIN is refused.
const STAFF_SESSION_MS = 6 * 3600_000;
const STAFF_MAX_FAILS = 5, STAFF_LOCK_MS = 15 * 60_000;
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (t: string) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
async function passwordHash(password: string, saltB64?: string) {
  const salt = saltB64 ? unb64(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password),
    "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: 210000 }, key, 256);
  return { salt: b64(salt), hash: b64(new Uint8Array(bits)) };
}
const validUsername = (u: string) => /^[a-z0-9._-]{3,30}$/.test(u);
async function staffUserCount(): Promise<number> {
  const { count, error } = await db.from("gift_staff_users")
    .select("id", { count: "exact", head: true });
  logDbError("staff-user-count", error);
  return count ?? 0;
}
async function makeStaffSession(name: string, username: string, role: string) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const token = b64(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const expiresAt = new Date(Date.now() + STAFF_SESSION_MS).toISOString();
  const { error } = await db.from("gift_staff_sessions").insert({
    token_hash: await sha256(token), username, display_name: name, role,
    expires_at: expiresAt });
  if (error) { logDbError("staff-session-save", error); return null; }
  return { staffToken: token, employeeName: name, username, role, expiresAt };
}
async function staffLogin(req: Request, b: any, ip: string) {
  const username = clean(b.username, 30).toLowerCase();
  const password = String(b.password ?? "");
  if (!validUsername(username) || !password || password.length > 200)
    return fail(req, "Wrong username or password.", 403);
  if (await rateLimited(`gift-staff-login:${ip}`, 20))
    return fail(req, "Too many tries. Please wait.", 429);
  const { data: user } = await db.from("gift_staff_users").select("*")
    .eq("username", username).eq("active", true).maybeSingle();
  // Hash even for unknown users so timing does not reveal usernames.
  const check = await passwordHash(password, user?.password_salt);
  const locked = user?.locked_until && new Date(user.locked_until).getTime() > Date.now();
  if (!user || locked || !timingSafeEq(check.hash, user.password_hash)) {
    if (user && !locked) {
      const fails = (user.failed_attempts ?? 0) + 1;
      await db.from("gift_staff_users").update({
        failed_attempts: fails >= STAFF_MAX_FAILS ? 0 : fails,
        locked_until: fails >= STAFF_MAX_FAILS
          ? new Date(Date.now() + STAFF_LOCK_MS).toISOString() : null,
        updated_at: new Date().toISOString(),
      }).eq("id", user.id);
    }
    await audit("gift-staff-login-wrong", `gift-staff-login:${ip}`, { username });
    return fail(req, locked
      ? "Locked. Too many wrong tries — wait 15 minutes."
      : "Wrong username or password.", 403);
  }
  await db.from("gift_staff_users").update({ failed_attempts: 0,
    locked_until: null, last_login_at: new Date().toISOString(),
    updated_at: new Date().toISOString() }).eq("id", user.id);
  const session = await makeStaffSession(user.display_name, user.username, user.role);
  if (!session) return fail(req, GENERIC, 500);
  await audit("gift-staff-login", `gift-staff-audit:${ip}`, { by: user.display_name });
  return json(req, { ok: true, ...session });
}
async function verifyStaffPin(b: any): Promise<{ name: string } | null> {
  const pin = clean(b.pin, 20);
  if (!/^\d{4,10}$/.test(pin)) return null;
  const { data: rows } = await db.from("kiosk_staff_pins").select("*").eq("active", true);
  for (const row of rows ?? [])
    if (row.pin_hash && await sha256(`${row.salt}:${pin}`) === row.pin_hash)
      return { name: row.name };
  if (STAFF_PIN_SHA256 && await sha256(pin) === STAFF_PIN_SHA256)
    return { name: "Shared staff PIN" };
  return null;
}
async function staffUnlock(req: Request, b: any, ip: string) {
  // Bootstrap only: once a username exists, PIN no longer opens staff.
  if (await staffUserCount() > 0)
    return fail(req, "Use your username and password.", 403);
  if (await rateLimited(`gift-staff-pin:${ip}`, 10))
    return fail(req, "Too many PIN tries. Please wait.", 429);
  const staff = await verifyStaffPin(b);
  if (!staff) {
    await audit("gift-staff-pin-wrong", `gift-staff-pin:${ip}`, {});
    return fail(req, "Wrong PIN.", 403);
  }
  const session = await makeStaffSession(staff.name, "bootstrap", "admin");
  if (!session) return fail(req, GENERIC, 500);
  return json(req, { ok: true, ...session, needsSetup: true });
}
async function staffAuth(b: any): Promise<{ name: string; username: string; role: string } | null> {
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


// ---------- gift funnel counter (Mike Dec 28 2026) ----------
// Anonymous counts only: how many people started "Send to a friend"
// and how far they got. One row per browser session + step (unique
// constraint), so retries/reloads never double-count a person. No
// names, cells, amounts or IPs are stored in gift_funnel_events.
// Store-IP visits are skipped entirely (Mike Dec 31 2026), so staff
// opening/testing the gift page in store never inflate the counts.
const FUNNEL_STEPS = ["started", "searched", "found", "send", "checkout", "paid"];
async function funnelEvent(req: Request, b: any, ip: string) {
  // Mike Dec 31 2026: store visits do not count in the funnel.
  if (ip === BABY_CENTRAL_POS_IP) return json(req, { ok: true });
  const step = clean(b.step, 20);
  const sessionId = clean(b.sessionId, 64);
  if (!FUNNEL_STEPS.includes(step) || !/^[A-Za-z0-9-]{8,64}$/.test(sessionId))
    return fail(req, GENERIC, 400);
  if (await rateLimited(`gift-funnel:${ip}`, 600))
    return json(req, { ok: true }); // silently stop counting floods
  await audit("gift-funnel", `gift-funnel:${ip}`, { step });
  const { error } = await db.from("gift_funnel_events")
    .upsert({ session_id: sessionId, step },
      { onConflict: "session_id,step", ignoreDuplicates: true });
  logDbError("gift-funnel", error);
  return json(req, { ok: true });
}
const nyDayOf = (v: string) => new Intl.DateTimeFormat("en-CA",
  { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" })
  .format(new Date(v));
// Notify when back in stock (Mike Dec 29 2026): store the
// request only — NO automatic text/email to the customer.
// Staff see the list in Staff > Notify requests and contact
// the customer by hand; orders1 gets one staff email per new
// request (existing Resend sender). Contact stays staff-only.
async function notifyBackInStock(req: Request, b: any, ip: string) {
  if (clean(b.website, 100)) return json(req, { ok: true }); // honeypot
  const contact = clean(b.contact, 120);
  const slug = clean(b.slug, 160).toLowerCase();
  const name = clean(b.name, 200);
  const color = clean(b.color, 120);
  const variantId = /^\d+$/.test(clean(b.variantId, 30)) ? clean(b.variantId, 30) : null;
  const url = clean(b.url, 300);
  const email = isEmail(contact) ? contact.toLowerCase() : null;
  const phone = email ? null : digits(contact);
  if ((!email && (!phone || phone.length !== 10)) ||
      !/^[a-z0-9][a-z0-9-]*$/.test(slug) || !name)
    return fail(req, "Please enter a valid cell number or email.", 400);
  if (await rateLimited(`notify-stock:${ip}`, 20))
    return fail(req, GENERIC, 429);
  await audit("notify-back-in-stock", `notify-stock:${ip}`, { slug });
  // Dedupe: same contact + slug + variant already waiting.
  let q = db.from("notify_requests").select("id")
    .eq("slug", slug).eq("status", "waiting").limit(1);
  q = email ? q.eq("email", email) : q.eq("phone", phone);
  q = variantId ? q.eq("variant_id", variantId) : q.is("variant_id", null);
  const { data: dup, error: dupErr } = await q;
  if (dupErr) { logDbError("notify-back-in-stock", dupErr);
    return fail(req, "Notify list is not set up yet. Please call 718-372-2229.", 500); }
  if (dup && dup.length) return json(req, { ok: true, already: true });
  const { error } = await db.from("notify_requests").insert({
    email, phone, slug, product_name: name, variant_id: variantId,
    color: color || null,
    product_url: /^https:\/\/(product\.)?mystrollers\.com\//.test(url) ? url : null,
  });
  if (error) { logDbError("notify-back-in-stock", error);
    return fail(req, "Notify list is not set up yet. Please call 718-372-2229.", 500); }
  if (RESEND_API_KEY && GIFT_NOTIFY_EMAILS.length) {
    await sendResend({ from: GIFT_EMAIL_FROM, to: GIFT_NOTIFY_EMAILS,
      subject: `Notify request: ${name}`,
      text: `A customer asked to be notified when this is back:\n\n${name}` +
        (color ? `\nColor: ${color}` : "") +
        `\nContact: ${email || phone}` +
        `\nSee Staff > Notify requests. Contact the customer by hand when it is back.` });
  }
  return json(req, { ok: true });
}
async function staffNotifyList(req: Request, b: any) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const { data, error } = await db.from("notify_requests")
    .select("id,email,phone,slug,product_name,variant_id,color,product_url,status,created_at")
    .order("created_at", { ascending: false }).limit(200);
  if (error) { logDbError("staff-notify-list", error);
    return fail(req, "Notify list is not set up yet. Run the notify SQL first.", 500); }
  return json(req, { ok: true, requests: data ?? [] });
}
async function staffNotifyDone(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const id = clean(b.id, 60);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return fail(req, GENERIC, 400);
  const { error } = await db.from("notify_requests")
    .update({ status: "done", done_at: new Date().toISOString(),
      done_by: staff.name }).eq("id", id);
  if (error) { logDbError("staff-notify-done", error); return fail(req, GENERIC, 500); }
  await audit("staff-notify-done", `staff-notify:${ip}`, { by: staff.name });
  return json(req, { ok: true });
}
async function staffFunnel(req: Request, b: any) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const since = new Date(Date.now() - 8 * 86400_000).toISOString();
  const { data, error } = await db.from("gift_funnel_events")
    .select("session_id,step,created_at").gte("created_at", since)
    .order("created_at", { ascending: true }).limit(20000);
  if (error) { logDbError("staff-funnel", error);
    return fail(req, "Gift funnel is not set up yet. Run the gift funnel SQL first.", 500); }
  const today = nyDayOf(new Date().toISOString());
  const weekStart = nyDayOf(new Date(Date.now() - 6 * 86400_000).toISOString());
  const blank = () => Object.fromEntries(FUNNEL_STEPS.map((s) => [s, 0]));
  const counts: any = { today: blank(), week: blank() };
  for (const r of data ?? []) {
    if (!FUNNEL_STEPS.includes(r.step)) continue;
    const day = nyDayOf(r.created_at);
    if (day === today) counts.today[r.step]++;
    if (day >= weekStart && day <= today) counts.week[r.step]++;
  }
  return json(req, { ok: true, steps: FUNNEL_STEPS, today, weekStart, ...counts });
}

// ---------- own search analytics + IP abuse auto-block ----------
// Mike Dec 29 2026: "hackers that try to use page a lot. Can u block
// ip automatically" — yes, backend side. Anonymous counts only in
// search_events. Abuse tracking keys on an HMAC-SHA256 hash of the
// IP; the plain IP is also stored on the block/allowed row only so
// staff can see which IP it is (Mike Dec 29 2026: "Not showing the
// ip blocked") — shown in staff Search Analytics only, never public.
// Thresholds: >60 search/click events in 1 minute OR >300 in 1 hour
// from one IP hash => auto-block 24h. Repeat abuse (a prior block on
// record) => 7 days. Blocked: 429, event NOT inserted, other
// shoppers unaffected. Staff can unblock from Search Analytics.
// Honest limit: search.html is a static GitHub Pages file, so no
// server can stop a blocked IP from loading that HTML/catalog (it
// is public feed data anyway). This protects the analytics/backend
// and the future mystrollers.com header plug-in beacon path.
const SEARCH_ABUSE_PER_MIN = 60;
const SEARCH_ABUSE_PER_HOUR = 300;
const SEARCH_BLOCK_MS = 24 * 3600_000;
const SEARCH_BLOCK_REPEAT_MS = 7 * 24 * 3600_000;
async function searchIpHash(ip: string) {
  return await hmacHex(SERVICE_KEY || "baby-central-search", `search-ip:${ip}`);
}
// Pure decision, unit-tested in tests/search-ip-block.test.mjs
// (mirrored there): counts include the current event.
function searchAbuseDecision(perMin: number, perHour: number, priorBlocks: number) {
  if (perMin > SEARCH_ABUSE_PER_MIN)
    return { block: true, reason: `>${SEARCH_ABUSE_PER_MIN} search events in 1 minute`,
      ms: priorBlocks > 0 ? SEARCH_BLOCK_REPEAT_MS : SEARCH_BLOCK_MS };
  if (perHour > SEARCH_ABUSE_PER_HOUR)
    return { block: true, reason: `>${SEARCH_ABUSE_PER_HOUR} search events in 1 hour`,
      ms: priorBlocks > 0 ? SEARCH_BLOCK_REPEAT_MS : SEARCH_BLOCK_MS };
  return { block: false, reason: "", ms: 0 };
}
// Manual IP block (Mike Dec 29 2026: "block that" IP in own search
// too). Staff type an IP in Search Analytics -> Blocked IPs; it is
// hashed server-side exactly like auto-block, the plain IP is kept
// in ip_plain so the staff list shows it, and it is blocked
// PERMANENTLY (blocked_until year 9999,
// reason "Manual block by <staff>") until staff Unblocks it.
// Auto-block can never shorten it: blocked check returns 429
// before any auto-block upsert. No SQL migration needed.
const SEARCH_MANUAL_BLOCK_UNTIL = "9999-12-31T00:00:00.000Z";
const isManualSearchBlock = (reason: unknown) =>
  String(reason ?? "").startsWith("Manual block");
// Edit a blocked entry (Mike Dec 29 2026: "its their but need it to
// edit"): change expiry permanent / 24h / 7d (from now) + note.
// Pure, unit-tested. Reason column is <=120 chars, so the note is
// capped and folded into "Manual block by <staff>: <note>" — the
// prefix keeps it a manual block auto-block can never shorten.
function searchBlockEdit(duration: unknown, note: unknown,
  staffName: unknown, nowMs: number) {
  const d = clean(duration, 20);
  const until = d === "permanent" ? SEARCH_MANUAL_BLOCK_UNTIL
    : d === "24h" ? new Date(nowMs + SEARCH_BLOCK_MS).toISOString()
    : d === "7d" ? new Date(nowMs + SEARCH_BLOCK_REPEAT_MS).toISOString()
    : "";
  if (!until) return null;
  const who = clean(staffName, 40) || "staff";
  const n = clean(note, 80).replace(/\s+/g, " ");
  const reason = (`Manual block by ${who}` + (n ? `: ${n}` : "")).slice(0, 120);
  return { blocked_until: until, reason, duration: d };
}
// Pure, unit-tested: normalize like clientIp() so the manual hash
// matches the event hash, validate v4/v6 shape.
function validIpAddress(raw: unknown): string {
  const ip = normalizeIp(clean(raw, 80));
  if (!ip || ip === "unknown") return "";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip))
    return ip.split(".").map(Number).some((n) => n > 255) ? "" : ip;
  if (ip.includes(":") && /^[0-9a-f:]+$/.test(ip) &&
      ip.split("::").length <= 2 &&
      ip.split(":").every((g) => g === "" || /^[0-9a-f]{1,4}$/.test(g)))
    return ip;
  return "";
}
// Manual block additionally refuses store/private IPs (blocking the
// POS or a LAN address would block the store itself).
function validManualBlockIp(raw: unknown): string {
  const ip = validIpAddress(raw);
  if (!ip || ip === BABY_CENTRAL_POS_IP) return "";
  return isPublicIp(ip) ? ip : "";
}
// Always allowed IPs (Mike Dec 29 2026: "make always allowed ip
// section so it doesnt block"): staff list in Search Analytics.
// An allowed IP is NEVER blocked — auto-block, honeypot and manual
// block all skip/refuse it, and adding it clears any current block.
// Store/private IPs are allowed here on purpose (that is the point).
// Table search_ip_allowed (search-ip-allowed-migration.sql); if the
// SQL has not run yet the check fails open (normal blocking).
async function searchIpAllowed(ipHash: string): Promise<boolean> {
  const { data, error } = await db.from("search_ip_allowed")
    .select("ip_hash").eq("ip_hash", ipHash).maybeSingle();
  if (error) { logDbError("search-ip-allowed-lookup", error); return false; }
  return !!data;
}
async function searchEvent(req: Request, b: any, ip: string) {
  const kind = clean(b.kind, 10);
  const term = clean(b.term, 80).toLowerCase();
  if (!["search", "click"].includes(kind)) return fail(req, GENERIC, 400);
  if (kind === "search" && term.length < 2) return json(req, { ok: true });
  const ipHash = await searchIpHash(ip || "unknown");
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const plainIp = validIpAddress(ip);
  // 0) Always allowed? Never blocked, no hit counting — straight to
  //    recording the event below.
  const allowed = await searchIpAllowed(ipHash);
  // 1) Already blocked? 429, no event, no hit row (block does not
  //    extend itself), just bump counters for the staff list.
  const { data: blockRow, error: blockErr } = await db.from("search_ip_blocks")
    .select("*").eq("ip_hash", ipHash).maybeSingle();
  if (blockErr) logDbError("search-ip-block-lookup", blockErr); // fail open for shoppers if SQL not run yet
  if (!allowed && blockRow?.blocked_until && new Date(blockRow.blocked_until).getTime() > now) {
    await db.from("search_ip_blocks").update({
      hit_count: (blockRow.hit_count ?? 0) + 1, last_seen: nowIso,
      ...(plainIp && !blockRow.ip_plain ? { ip_plain: plainIp } : {}),
    }).eq("ip_hash", ipHash);
    return fail(req, "Too many searches. Please slow down and try again later.", 429);
  }
  // 2) Honeypot: real page sends hp:"" — a filled hp is a bot form-fill.
  const honeypot = clean(b.hp, 80);
  // 3) Record hit, then count last minute / last hour (incl. current).
  const { error: hitErr } = allowed ? { error: null }
    : await db.from("search_ip_hits").insert({ ip_hash: ipHash });
  if (hitErr) logDbError("search-ip-hit", hitErr);
  let perMin = 0, perHour = 0;
  if (!hitErr && !allowed) {
    const [m, h] = await Promise.all([
      db.from("search_ip_hits").select("id", { count: "exact", head: true })
        .eq("ip_hash", ipHash).gte("created_at", new Date(now - 60_000).toISOString()),
      db.from("search_ip_hits").select("id", { count: "exact", head: true })
        .eq("ip_hash", ipHash).gte("created_at", new Date(now - 3600_000).toISOString()),
    ]);
    perMin = m.count ?? 0; perHour = h.count ?? 0;
    // Opportunistic prune: hits older than 2 hours are useless.
    if (Math.random() < 0.02)
      await db.from("search_ip_hits").delete()
        .lt("created_at", new Date(now - 2 * 3600_000).toISOString());
  }
  const priorBlocks = blockRow?.block_count ?? 0;
  const decision = allowed
    ? { block: false, reason: "", ms: 0 }
    : honeypot
      ? { block: true, reason: "honeypot field filled (bot)",
          ms: priorBlocks > 0 ? SEARCH_BLOCK_REPEAT_MS : SEARCH_BLOCK_MS }
      : searchAbuseDecision(perMin, perHour, priorBlocks);
  if (decision.block) {
    const { error } = await db.from("search_ip_blocks").upsert({
      ip_hash: ipHash, ip_plain: plainIp || blockRow?.ip_plain || null,
      blocked_until: new Date(now + decision.ms).toISOString(),
      reason: decision.reason,
      hit_count: (blockRow?.hit_count ?? 0) + Math.max(perHour, 1),
      block_count: priorBlocks + 1,
      first_seen: blockRow?.first_seen ?? nowIso,
      last_seen: nowIso, unblocked_at: null, unblocked_by: null,
    }, { onConflict: "ip_hash" });
    logDbError("search-ip-block", error);
    return fail(req, "Too many searches. Please slow down and try again later.", 429);
  }
  const rc = Number.isFinite(b.resultCount) ? Math.max(0, Math.min(100000, Math.floor(b.resultCount))) : null;
  const { error } = await db.from("search_events").insert({
    kind, term, result_count: kind === "search" ? rc : null,
    product_name: kind === "click" ? clean(b.productName, 200) || null : null,
    product_url: kind === "click" ? clean(b.productUrl, 500) || null : null,
  });
  logDbError("search-event", error);
  return json(req, { ok: true });
}
// Variation deep link (Mike Dec 29 2026): search thumb click goes
// straight to that color. Lightspeed selects a variant with
// product.html?id=<variantId>. Feed additional images carry only a
// CDN file id, so match that file id against each variant's
// featured image id from product ?format=json (same source the
// kiosk product-variants action uses), cached 6h per product.
// No match (lifestyle/dimension extra) => variantId null, plain
// product URL; the search page falls back gracefully.
const searchVariantCache = new Map<string, { at: number; data: any }>();
function searchVariantKey(raw: unknown): string {
  let u: URL;
  try { u = new URL(clean(raw, 500)); } catch { return ""; }
  if (!/(^|\.)mystrollers\.com$/.test(u.hostname) || !u.pathname.endsWith(".html"))
    return "";
  return u.origin + u.pathname;
}
async function searchProductVariants(key: string): Promise<any | null> {
  const hit = searchVariantCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.data;
  const r = await fetch(key + "?format=json",
    { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8000) })
    .catch(() => null);
  if (!r?.ok) return null;
  const prod = (await r.json().catch(() => ({})))?.product;
  let rawVars = (prod?.variants && typeof prod.variants === "object")
    ? Object.values(prod.variants) as any[] : [];
  // Sole-variant products (Mike Dec 30 2026, Bugaboo Butterfly1
  // Car Seat Adaptor $69.95: every button said "Could not check
  // this item"): Lightspeed ?format=json returns variants:false
  // (no options/matrix) for a one-variant product — its only
  // variant id is product.vid (adaptor: id 52523402, vid
  // 86369297, sku 100045001, image 48126926). Synthesize that
  // sole variant ONLY when variants is literally false, so a
  // multi-variant product whose variants failed to parse never
  // guesses its default color (vid there is just the first
  // color, e.g. Vista V3). Fixes search + product + accessories,
  // which all share this resolver.
  if (!rawVars.length && prod?.variants === false && prod?.vid)
    rawVars = [{ id: prod.vid, title: prod.variant ?? "",
      sku: prod.sku ?? "", image: prod.image ?? "",
      price: prod.price ?? null }];
  // Add to Cart (Mike Dec 29 10:19 AM, sample A): mystrollers.com
  // cart-add is /cart/add/<variantId>/ (saved product pages show
  // that exact anchor + product_configure_form action; Lightspeed
  // C-Series snippet is cart/add/<product.vid>). variants[] stays
  // featured-image-only for thumb ordering; variantCount +
  // soleVariant let the card add a one-variant product exactly
  // even when its shown image matches no featured image. Multi-
  // variant with no image match must NOT guess a color.
  const origin = new URL(key).origin;
  const allVars = rawVars.filter((v: any) => v?.id).map((v: any) => ({
    variantId: String(v.id), label: clean(v.title, 160),
    // Variant SKU for product page top line (Mike Dec 29): real
    // Lightspeed variant sku only, never invented; '' if absent
    // so the page falls back to feed MPN.
    sku: clean(v.sku ?? "", 80),
    // Exact variant price (Mike Jan 1 2027, Willa Pro Ivory
    // Boucle $1,399 vs feed/product $1,299): cart charges the
    // variant price, so pages must show it. null if absent.
    price: (() => { const n = Number(v.price?.price_incl ?? v.price?.price);
      return Number.isFinite(n) && n > 0 ? n : null; })(),
    imageId: v.image ? String(v.image) : "",
    url: `${key}?id=${encodeURIComponent(String(v.id))}`,
    cartUrl: `${origin}/cart/add/${encodeURIComponent(String(v.id))}/`,
  }));
  const data = {
    variants: allVars.filter((v: any) => v.imageId),
    // All variants (incl. no featured image) so the card can match
    // the shown color label to ONE exact variant for Add to Cart /
    // Registry when the main image matches no variant image.
    allVariants: allVars,
    variantCount: allVars.length,
    soleVariant: allVars.length === 1 ? allVars[0] : null,
  };
  searchVariantCache.set(key, { at: Date.now(), data });
  return data;
}
async function searchVariantResolve(req: Request, b: any, ip: string) {
  // Batch form (Mike Dec 29 10:10 AM): {urls:[...]} returns every
  // variant featured image per product in one call, so the search
  // page can put main variation thumbs FIRST and gallery extras
  // after. Single form {url,image} kept for compatibility.
  if (Array.isArray(b.urls)) {
    const keys = [...new Set(b.urls.map(searchVariantKey).filter(Boolean))].slice(0, 24);
    if (!keys.length) return fail(req, GENERIC, 400);
    if (await rateLimited(`search-variant:${ip}`, 600))
      return fail(req, "Too many tries. Please slow down.", 429);
    await audit("search-variant-resolve", `search-variant:${ip}`,
      { batch: keys.length });
    const results: Record<string, any> = {};
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(6, keys.length) }, async () => {
      while (i < keys.length) {
        const key = keys[i++];
        results[key] = (await searchProductVariants(key)) ??
          { variants: [], allVariants: [], variantCount: 0, soleVariant: null };
      }
    }));
    return json(req, { ok: true, results });
  }
  const key = searchVariantKey(b.url);
  if (!key) return fail(req, GENERIC, 400);
  const fileId = (clean(b.image, 500).match(/\/files\/(\d+)\//) || [])[1] || "";
  if (await rateLimited(`search-variant:${ip}`, 600))
    return fail(req, "Too many tries. Please slow down.", 429);
  await audit("search-variant-resolve", `search-variant:${ip}`, { url: key });
  const data = (await searchProductVariants(key)) ??
    { variants: [], allVariants: [], variantCount: 0, soleVariant: null };
  const vars = data.variants;
  const v = fileId ? vars.find((x: any) => x.imageId === fileId) : undefined;
  return json(req, v
    ? { ok: true, variantId: v.variantId, label: v.label, url: v.url,
        cartUrl: v.cartUrl, variants: vars, allVariants: data.allVariants,
        variantCount: data.variantCount, soleVariant: data.soleVariant }
    : { ok: true, variantId: null, url: key, variants: vars,
        allVariants: data.allVariants,
        variantCount: data.variantCount, soleVariant: data.soleVariant });
}
async function staffSearchAnalytics(req: Request, b: any) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const since = new Date(Date.now() - 31 * 86400_000).toISOString();
  const { data, error } = await db.from("search_events")
    .select("kind,term,result_count,product_name,product_url,created_at")
    .gte("created_at", since).order("created_at", { ascending: true }).limit(50000);
  if (error) { logDbError("staff-search-analytics", error);
    return fail(req, "Search analytics is not set up yet. Run the search events SQL first.", 500); }
  const today = nyDayOf(new Date().toISOString());
  const starts: any = { today, week: nyDayOf(new Date(Date.now() - 6 * 86400_000).toISOString()),
    month: nyDayOf(new Date(Date.now() - 29 * 86400_000).toISOString()) };
  const out: any = { ok: true };
  for (const range of ["today", "week", "month"]) {
    const rows = (data ?? []).filter((r: any) => nyDayOf(r.created_at) >= starts[range]);
    const searches = rows.filter((r: any) => r.kind === "search");
    const clicks = rows.filter((r: any) => r.kind === "click");
    const tally = (list: any[], key: (r: any) => string) => {
      const m = new Map<string, number>();
      for (const r of list) { const k = key(r); if (k) m.set(k, (m.get(k) ?? 0) + 1); }
      return [...m.entries()].sort((a, b) => b[1] - a[1]);
    };
    out[range] = {
      total: searches.length, clicks: clicks.length,
      zero: searches.filter((r: any) => r.result_count === 0).length,
      terms: tally(searches, (r: any) => r.term).slice(0, 20).map(([term, count]) => ({ term, count })),
      noResults: tally(searches.filter((r: any) => r.result_count === 0), (r: any) => r.term)
        .slice(0, 20).map(([term, count]) => ({ term, count })),
      products: tally(clicks, (r: any) => r.product_name).slice(0, 20).map(([name, count]) => ({
        name, count, url: clicks.find((r: any) => r.product_name === name)?.product_url ?? "" })),
      perDay: tally(searches, (r: any) => nyDayOf(r.created_at)).sort().map(([day, count]) => ({ day, count })),
    };
  }
  // Blocked IPs with plain IP for staff (older rows made before
  // ip_plain existed show the short id until the IP is re-entered
  // or hits again). Missing table/column (SQL not run yet) =>
  // empty list, analytics still work.
  const { data: blocks, error: blocksErr } = await db.from("search_ip_blocks")
    .select("ip_hash,ip_plain,blocked_until,reason,hit_count,block_count,first_seen,last_seen")
    .gt("blocked_until", new Date().toISOString())
    .order("last_seen", { ascending: false }).limit(100);
  if (blocksErr) logDbError("staff-search-blocks", blocksErr);
  out.blocked = (blocks ?? []).map((r: any) => ({
    id: String(r.ip_hash).slice(0, 10), ipHash: r.ip_hash,
    ip: r.ip_plain ?? "",
    manual: isManualSearchBlock(r.reason),
    permanent: new Date(r.blocked_until).getFullYear() > 9000,
    blockedUntil: r.blocked_until, reason: r.reason,
    hits: r.hit_count, blockCount: r.block_count,
    firstSeen: r.first_seen, lastSeen: r.last_seen,
  }));
  out.blockedCount = out.blocked.length;
  const { data: allowedRows, error: allowedErr } = await db.from("search_ip_allowed")
    .select("ip_hash,ip_plain,note,added_by,created_at")
    .order("created_at", { ascending: true }).limit(100);
  if (allowedErr) logDbError("staff-search-allowed", allowedErr);
  out.allowed = (allowedRows ?? []).map((r: any) => ({
    id: String(r.ip_hash).slice(0, 10), ipHash: r.ip_hash,
    ip: r.ip_plain ?? "", note: r.note ?? "",
    addedBy: r.added_by ?? "", createdAt: r.created_at,
  }));
  out.allowedCount = out.allowed.length;
  return json(req, out);
}
async function staffSearchUnblock(req: Request, b: any) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const ipHash = clean(b.ipHash, 128).toLowerCase();
  if (!/^[a-f0-9]{16,128}$/.test(ipHash)) return fail(req, GENERIC, 400);
  const nowIso = new Date().toISOString();
  const { data, error } = await db.from("search_ip_blocks")
    .update({ blocked_until: nowIso, unblocked_at: nowIso, unblocked_by: staff.name })
    .eq("ip_hash", ipHash).select("ip_hash").maybeSingle();
  if (error) { logDbError("staff-search-unblock", error);
    return fail(req, "Unblock failed. Run the search IP block SQL first.", 500); }
  if (!data) return fail(req, "That blocked entry was not found.", 404);
  // Clear its hit window so a normal shopper is not instantly re-blocked.
  await db.from("search_ip_hits").delete().eq("ip_hash", ipHash);
  return json(req, { ok: true, unblocked: ipHash.slice(0, 10) });
}
async function staffSearchBlockIp(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const target = validManualBlockIp(b.ip);
  if (!target)
    return fail(req, "Enter a valid public IP address (not the store or a private IP).", 400);
  if (await rateLimited(`staff-search-block:${ip}`, 60))
    return fail(req, "Too many tries. Please slow down.", 429);
  const ipHash = await searchIpHash(target);
  if (await searchIpAllowed(ipHash))
    return fail(req, "That IP is in Always allowed, so it cannot be blocked. Remove it from Always allowed first.", 400);
  const nowIso = new Date().toISOString();
  const { data: existing } = await db.from("search_ip_blocks")
    .select("*").eq("ip_hash", ipHash).maybeSingle();
  const { error } = await db.from("search_ip_blocks").upsert({
    ip_hash: ipHash, ip_plain: target,
    blocked_until: SEARCH_MANUAL_BLOCK_UNTIL,
    reason: `Manual block by ${clean(staff.name, 60) || "staff"}`,
    hit_count: existing?.hit_count ?? 0,
    block_count: (existing?.block_count ?? 0) + 1,
    first_seen: existing?.first_seen ?? nowIso,
    last_seen: nowIso, unblocked_at: null, unblocked_by: null,
  }, { onConflict: "ip_hash" });
  if (error) { logDbError("staff-search-block-ip", error);
    return fail(req, "Block failed. Run the search IP block SQL first.", 500); }
  await audit("staff-search-block-ip", `staff-search-block:${ip}`,
    { by: staff.name, id: ipHash.slice(0, 10), ip: target });
  return json(req, { ok: true, blocked: target, manual: true });
}

async function staffSearchBlockEdit(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const ipHash = clean(b.ipHash, 128).toLowerCase();
  if (!/^[a-f0-9]{16,128}$/.test(ipHash)) return fail(req, GENERIC, 400);
  const edit = searchBlockEdit(b.duration, b.note, staff.name, Date.now());
  if (!edit) return fail(req, "Pick Permanent, 24 hours, or 7 days.", 400);
  if (await rateLimited(`staff-search-block-edit:${ip}`, 60))
    return fail(req, "Too many tries. Please slow down.", 429);
  const { data, error } = await db.from("search_ip_blocks")
    .update({ blocked_until: edit.blocked_until, reason: edit.reason,
      unblocked_at: null, unblocked_by: null })
    .eq("ip_hash", ipHash)
    .gt("blocked_until", new Date().toISOString())
    .select("ip_hash,blocked_until,reason").maybeSingle();
  if (error) { logDbError("staff-search-block-edit", error);
    return fail(req, "Edit failed. Run the search IP block SQL first.", 500); }
  if (!data) return fail(req, "That blocked entry was not found (it may have expired).", 404);
  await audit("staff-search-block-edit", `staff-search-block:${ip}`,
    { by: staff.name, id: ipHash.slice(0, 10), duration: edit.duration });
  return json(req, { ok: true, edited: ipHash.slice(0, 10),
    blockedUntil: data.blocked_until, reason: data.reason });
}

async function staffSearchAllowIp(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const target = validIpAddress(b.ip);
  if (!target) return fail(req, "Enter a valid IP address.", 400);
  if (await rateLimited(`staff-search-allow:${ip}`, 60))
    return fail(req, "Too many tries. Please slow down.", 429);
  const ipHash = await searchIpHash(target);
  const { error } = await db.from("search_ip_allowed").upsert({
    ip_hash: ipHash, ip_plain: target,
    note: clean(b.note, 80).replace(/\s+/g, " "),
    added_by: clean(staff.name, 60) || "staff",
  }, { onConflict: "ip_hash" });
  if (error) { logDbError("staff-search-allow-ip", error);
    return fail(req, "Allow failed. Run the search IP allowed SQL first.", 500); }
  // Never blocked means right now too: clear any current block +
  // hit window for this IP.
  const nowIso = new Date().toISOString();
  await db.from("search_ip_blocks")
    .update({ blocked_until: nowIso, unblocked_at: nowIso,
      unblocked_by: staff.name, ip_plain: target })
    .eq("ip_hash", ipHash);
  await db.from("search_ip_hits").delete().eq("ip_hash", ipHash);
  await audit("staff-search-allow-ip", `staff-search-allow:${ip}`,
    { by: staff.name, id: ipHash.slice(0, 10), ip: target });
  return json(req, { ok: true, allowed: target });
}
async function staffSearchAllowRemove(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const ipHash = clean(b.ipHash, 128).toLowerCase();
  if (!/^[a-f0-9]{16,128}$/.test(ipHash)) return fail(req, GENERIC, 400);
  if (await rateLimited(`staff-search-allow:${ip}`, 60))
    return fail(req, "Too many tries. Please slow down.", 429);
  const { data, error } = await db.from("search_ip_allowed")
    .delete().eq("ip_hash", ipHash).select("ip_hash,ip_plain").maybeSingle();
  if (error) { logDbError("staff-search-allow-remove", error);
    return fail(req, "Remove failed. Run the search IP allowed SQL first.", 500); }
  if (!data) return fail(req, "That allowed entry was not found.", 404);
  await audit("staff-search-allow-remove", `staff-search-allow:${ip}`,
    { by: staff.name, id: ipHash.slice(0, 10), ip: data.ip_plain ?? "" });
  return json(req, { ok: true, removed: data.ip_plain ?? ipHash.slice(0, 10) });
}

// ---------- staff search control (Mike Dec 29 2026) ----------
// Pins/synonyms/blocks staff-editable; public search-config read by
// search page + header widget. Update Now: staff click fetches the
// CURRENT mystrollers feed server-side, parses it, stores catalog
// override in search_catalog; page/widget use it when newer than
// their baked-in catalog. Hourly GitHub rebuild still runs as base.
const SEARCH_FEED_URL = "https://www.mystrollers.com/feed/custom/3847";
async function searchRulesAll() {
  const { data, error } = await db.from("search_rules")
    .select("kind,term,value").order("term").limit(500);
  if (error) { logDbError("search-rules", error); return null; }
  return data ?? [];
}
// Brand logo row (Mike Dec 29 2026): stored in search_rules as
// kind='brandrow', term=brand name, value=position. Staff edits
// order/list in search control; search page shows one row, no
// scroll, only logos that fit — order decides which show first.
// No saved row => page default 26 (fail open).
const brandRowOf = (rows: any[] | null) => (rows ?? [])
  .filter((r) => r.kind === "brandrow")
  .sort((a, b) => (parseInt(a.value) || 0) - (parseInt(b.value) || 0))
  .map((r) => r.term).filter(Boolean);
const rulesOnly = (rows: any[] | null) => (rows ?? [])
  .filter((r) => r.kind !== "brandrow");
async function searchStockRow() {
  const { data, error } = await db.from("search_stock")
    .select("stock,product_count,variant_count,in_count,backorder_count,out_count,updated_at,updated_by,last_error,last_error_at")
    .eq("id", 1).maybeSingle();
  if (error) { logDbError("search-stock", error); return null; }
  return data ?? null;
}
const stockMeta = (row: any) => row ? {
  stockUpdatedAt: row.updated_at ?? null, stockBy: row.updated_by ?? null,
  stockProducts: row.product_count ?? null, stockVariants: row.variant_count ?? null,
  stockIn: row.in_count ?? null, stockBackorder: row.backorder_count ?? null,
  stockOut: row.out_count ?? null,
  stockError: row.last_error ?? null, stockErrorAt: row.last_error_at ?? null,
} : { stockUpdatedAt: null, stockBy: null, stockProducts: null,
  stockVariants: null, stockIn: null, stockBackorder: null, stockOut: null,
  stockError: null, stockErrorAt: null };

// Popular chips (Mike Dec 29 2026 11:42 AM): top people searches,
// last 30 days, for the search page chips. Normalized terms only;
// a term qualifies with >=3 searches AND (results>0 on a search OR
// a click) — no-result-only terms never become chips. Staff-blocked
// terms excluded. Ranked by searches, clicks break/boost (score =
// searches + clicks). Page uses them only when >=4 qualify, else
// its fallback 8. Cached 10 min so search-config stays cheap.
const TOP_TERM_MIN_SEARCHES = 3;
const topTermNorm = (v: unknown) => clean(v, 80).toLowerCase()
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
const TOP_TERM_DISPLAY: Record<string, string> = {
  vista: "Vista", "car seat": "Car seat", liing: "Liing",
  mamaroo: "MamaRoo", bugaboo: "Bugaboo", crib: "Crib",
  dresser: "Dresser", minu: "Minu", uppababy: "UPPAbaby",
  doona: "Doona", cybex: "Cybex", clek: "Clek", stokke: "Stokke",
  "peg perego": "Peg-Perego", "maxi cosi": "Maxi-Cosi",
  "high chair": "High chair", stroller: "Stroller",
};
const topTermDisplay = (t: string) => TOP_TERM_DISPLAY[t] ??
  t.split(" ").map((w) => w ? w[0].toUpperCase() + w.slice(1) : w).join(" ");
function topSearchTerms(rows: any[], blocked: Set<string>) {
  const m = new Map<string, { searches: number; clicks: number; hasResults: boolean }>();
  for (const r of rows ?? []) {
    const term = topTermNorm(r?.term);
    if (term.length < 2 || term.length > 40 || term.split(" ").length > 5) continue;
    if (blocked.has(term) || /^\d+$/.test(term)) continue;
    const e = m.get(term) ?? { searches: 0, clicks: 0, hasResults: false };
    if (r.kind === "search") {
      e.searches++;
      if (Number(r.result_count) > 0) e.hasResults = true;
    } else if (r.kind === "click") e.clicks++;
    else continue;
    m.set(term, e);
  }
  return [...m.entries()]
    .filter(([, e]) => e.searches >= TOP_TERM_MIN_SEARCHES &&
      (e.hasResults || e.clicks > 0))
    .map(([term, e]) => ({ term: topTermDisplay(term),
      count: e.searches, clicks: e.clicks, score: e.searches + e.clicks }))
    .sort((a, b) => b.score - a.score || b.count - a.count ||
      a.term.localeCompare(b.term))
    .slice(0, 8)
    .map(({ term, count, clicks }) => ({ term, count, clicks }));
}
let topTermsCache: { at: number; terms: any[] } | null = null;
async function searchTopTerms30d(rules: any[] | null) {
  if (topTermsCache && Date.now() - topTermsCache.at < 10 * 60_000)
    return topTermsCache.terms;
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const { data, error } = await db.from("search_events")
    .select("kind,term,result_count,created_at")
    .gte("created_at", since).order("created_at", { ascending: false })
    .limit(50000);
  if (error) { logDbError("search-top-terms", error); return []; }
  const blocked = new Set((rules ?? []).filter((r) => r.kind === "block")
    .map((r) => topTermNorm(r.term)).filter(Boolean));
  const terms = topSearchTerms(data ?? [], blocked);
  topTermsCache = { at: Date.now(), terms };
  return terms;
}
async function searchConfig(req: Request, b: any) {
  const rules = await searchRulesAll();
  const { data: cat } = await db.from("search_catalog")
    .select("products,product_count,updated_at").eq("id", 1).maybeSingle();
  const stockRow = await searchStockRow();
  const builtAt = Date.parse(clean(b.builtAt, 40)) || 0;
  const catAt = cat?.updated_at ? Date.parse(cat.updated_at) : 0;
  return json(req, { ok: true, rules: rulesOnly(rules), brandRow: brandRowOf(rules),
    topTerms: await searchTopTerms30d(rules),
    catalogUpdatedAt: cat?.updated_at ?? null,
    catalogCount: cat?.product_count ?? null,
    // Only ship the big catalog when it beats the baked-in one.
    catalog: (cat && catAt > builtAt) ? cat.products : null,
    // True stock always ships (compact slug/variant map): it can be
    // newer than either catalog. No row/SQL yet => null, page falls
    // back to feed availability and says so in staff, never fakes.
    // skuIndex + variantIndex stay server-side (search-sku /
    // search-variant-name) so this payload and the page
    // localStorage cache do not grow by ~5,000 entries.
    stock: stockRow?.stock ? { p: stockRow.stock.p, v: stockRow.stock.v } : null,
    ...stockMeta(stockRow) });
}
async function searchSku(req: Request, b: any, ip: string) {
  const code = clean(b.q, 40).toLowerCase().replace(/[^a-z0-9]/g, "");
  // Letters-only SKUs exist (Mike Jan 1 2027: 7AM CSC-PST,
  // CSC-TEDAO): no digit required. Alpha-only = exact match
  // only below, so a plain word can never prefix-inject a SKU.
  if (code.length < 4)
    return json(req, { ok: true, hits: [] });
  if (await rateLimited(`search-sku:${ip}`, 300))
    return json(req, { ok: true, hits: [] });
  const stockRow = await searchStockRow();
  const idx = stockRow?.stock?.skuIndex ?? {};
  const toHit = (a: any[]) => ({ slug: a[0], variantId: a[1],
    label: a[2], code: a[3], kind: a[4] });
  if (idx[code]) return json(req, { ok: true, hits: [toHit(idx[code])] });
  if (!/\d/.test(code)) return json(req, { ok: true, hits: [] });
  const hits: any[] = [];
  for (const k of Object.keys(idx)) {
    if (k.startsWith(code)) { hits.push(toHit(idx[k]));
      if (hits.length >= 8) break; }
  }
  return json(req, { ok: true, hits });
}
// Variant-name search (Mike Jan 1, 2027: "Love Struck" found
// nothing — it is a variant/pattern name, not in the product
// title/feed). Hourly true-stock refresh indexes every variant
// label; a query whose words ALL appear in a variant name hits
// that exact variant. Single generic color words (black, white)
// never inject — normal word search owns those. Fail open: no
// index yet (pre-refresh) = no hits, search unchanged.
const VARIANT_GENERIC = new Set(["black","white","grey","gray",
  "blue","pink","green","brown","beige","cream","natural","red",
  "navy","color","colour","size","style","default","standard",
  "small","medium","large","single","double","classic","stroller",
  "seat","crib","dresser","chair","blanket","swaddle","carrier",
  "bassinet","mattress","pillow","cover","adapter","tray","wheel"]);
const variantNameTokens = (x: any) => clean(x, 160).toLowerCase()
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean)
  .filter((t) => !["color","colour","size","style","option"]
    .includes(t));
const variantDisplayName = (label: string) => label
  .split("/").map((part) => part.includes(":")
    ? part.slice(part.indexOf(":") + 1).trim() : part.trim())
  .filter(Boolean).join(" / ");
async function searchVariantName(req: Request, b: any, ip: string) {
  const qt = variantNameTokens(b.q);
  const joined = qt.join("");
  if (!qt.length || joined.length < 4) return json(req, { ok: true, hits: [] });
  if (qt.length === 1 && (qt[0].length < 5 || VARIANT_GENERIC.has(qt[0])))
    return json(req, { ok: true, hits: [] });
  if (await rateLimited(`search-variant-name:${ip}`, 300))
    return json(req, { ok: true, hits: [] });
  const stockRow = await searchStockRow();
  const idx: any[] = Array.isArray(stockRow?.stock?.variantIndex)
    ? stockRow.stock.variantIndex : [];
  const phrase = qt.join(" ");
  const scored: any[] = [];
  for (const a of idx) {
    const lt = variantNameTokens(a[2]);
    // Mike Jan 1 2027: "Mico sea shadow" = product name + variant
    // color; label alone has no "mico", so also match slug tokens
    // (product title words). Require >=1 label token so pure
    // product-name queries don't inject every variant.
    const st = variantNameTokens(String(a[0] ?? "").replace(/-/g, " "));
    if (!qt.some((t) => lt.includes(t))) continue;
    if (!qt.every((t) => lt.includes(t) || st.includes(t))) continue;
    const name = variantDisplayName(String(a[2] ?? ""));
    const nt = variantNameTokens(name).join(" ");
    let score = 100 - (lt.length - qt.length) * 4 + (qt.every((t) => lt.includes(t)) ? 20 : 0);
    if (nt === phrase) score += 80;
    else if (nt.includes(phrase)) score += 50;
    scored.push({ slug: a[0], variantId: a[1], label: a[2],
      name, kind: "Variant", score });
  }
  scored.sort((x, y) => y.score - x.score ||
    String(x.name).localeCompare(String(y.name)));
  const hits: any[] = [], seenSlug = new Set<string>();
  for (const h of scored) {
    if (seenSlug.has(h.slug)) continue;
    seenSlug.add(h.slug);
    const { score, ...hit } = h;
    hits.push(hit);
    if (hits.length >= 8) break;
  }
  return json(req, { ok: true, hits });
}
async function staffSearchRules(req: Request, b: any) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const rules = await searchRulesAll();
  if (!rules) return fail(req, "Search control is not set up yet. Run the search rules SQL first.", 500);
  const { data: cat } = await db.from("search_catalog")
    .select("product_count,updated_at,updated_by").eq("id", 1).maybeSingle();
  const stockRow = await searchStockRow();
  return json(req, { ok: true, rules: rulesOnly(rules), brandRow: brandRowOf(rules),
    catalogUpdatedAt: cat?.updated_at ?? null,
    catalogCount: cat?.product_count ?? null,
    catalogBy: cat?.updated_by ?? null, ...stockMeta(stockRow) });
}
async function staffSearchRulesSave(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  if (!Array.isArray(b.rules) || b.rules.length > 300)
    return fail(req, "Too many rules.", 400);
  const rows: any[] = []; const seen = new Set<string>();
  for (const r of b.rules) {
    const kind = clean(r?.kind, 10);
    const term = clean(r?.term, 80).toLowerCase().trim();
    const value = clean(r?.value, 500).trim();
    if (!["pin", "synonym", "block"].includes(kind) || !term) continue;
    if (kind !== "block" && !value) continue;
    const k = `${kind}|${term}|${value.toLowerCase()}`;
    if (seen.has(k)) continue; seen.add(k);
    rows.push({ kind, term, value, created_by: staff.name,
      updated_at: new Date().toISOString() });
  }
  const { error: delErr } = await db.from("search_rules").delete()
    .in("kind", ["pin", "synonym", "block"]); // keep brandrow rows
  if (delErr) { logDbError("search-rules-save", delErr);
    return fail(req, "Save failed. Run the search rules SQL first.", 500); }
  if (rows.length) {
    const { error } = await db.from("search_rules").insert(rows);
    if (error) { logDbError("search-rules-save", error);
      return fail(req, "Save failed.", 500); }
  }
  await audit("staff-search-rules-save", `search-rules:${ip}`,
    { by: staff.name, rules: rows.length });
  return json(req, { ok: true, rules: rows.map(({kind,term,value}) => ({kind,term,value})) });
}
async function staffSearchBrandRowSave(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  if (!Array.isArray(b.brandRow) || b.brandRow.length < 1 || b.brandRow.length > 60)
    return fail(req, "Keep at least 1 brand logo (max 60).", 400);
  const names: string[] = []; const seen = new Set<string>();
  for (const x of b.brandRow) {
    const name = clean(x, 80).trim();
    const k = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!name || !k || seen.has(k)) continue;
    seen.add(k); names.push(name);
  }
  if (!names.length) return fail(req, "Keep at least 1 brand logo.", 400);
  const { error: delErr } = await db.from("search_rules").delete()
    .eq("kind", "brandrow");
  if (delErr) { logDbError("search-brandrow-save", delErr);
    return fail(req, "Save failed. Run the brand row SQL first.", 500); }
  const rows = names.map((term, i) => ({ kind: "brandrow", term,
    value: String(i), created_by: staff.name,
    updated_at: new Date().toISOString() }));
  const { error } = await db.from("search_rules").insert(rows);
  if (error) { logDbError("search-brandrow-save", error);
    return fail(req, "Save failed. Run the brand row SQL first.", 500); }
  await audit("staff-search-brandrow-save", `search-brandrow:${ip}`,
    { by: staff.name, brands: names.length });
  return json(req, { ok: true, brandRow: names });
}
function feedText(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<(?:[a-z]+:)?${tag}>([\\s\\S]*?)</(?:[a-z]+:)?${tag}>`));
  if (!m) return "";
  return m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim();
}
// Blank-brand inference (Mike Dec 29 2026, Natart image missing):
// same explicit audited title-prefix list as search build.py /
// update_search.py, so staff Update Now catalog matches hourly.
function inferBlankBrand(title: string): string {
  const t = title.toLowerCase().replace(/^(closeout!!\s*|\d{4}\s+)/, "");
  if (t.startsWith("cybex ")) return "Cybex";
  const prefixes: [string, string][] = [
    ["natart ", "Natart Juvenile"], ["namesake ", "Namesake"],
    ["britax ", "Britax"], ["phil and teds ", "Phil and Teds"],
    ["davinci ", "DaVinci"], ["evolur ", "Evolur"],
    ["tendertyme ", "Tendertyme"], ["slumber wunders ", "Slumber Wunders"],
    ["kushies ", "Kushies"], ["janod ", "Janod"],
    ["piccolino bambino ", "Piccolino Bambino"],
    ["kids preferred ", "Kids Preferred"], ["la mart ", "La Mart"],
    ["lambs & ivy ", "Lambs & Ivy"], ["tun ", "TunTun Baby"],
    ["saranoni ", "Saranoni"], ["motorola ", "Motorola"],
    ["martin aranda ", "Martin Aranda"],
  ];
  for (const [prefix, brand] of prefixes)
    if (t.startsWith(prefix)) return brand;
  return "";
}
function parseSearchFeed(xml: string) {
  const products: any[] = []; const seen = new Set<string>();
  for (const item of xml.split(/<item>/).slice(1)) {
    const body = item.split("</item>")[0];
    let title = feedText(body, "title").replace(/\s+/g, " ");
    let brand = feedText(body, "brand") || inferBlankBrand(title);
    if (brand.toLowerCase() === "uppababy") brand = "UPPAbaby";
    if (brand && title.toLowerCase().startsWith(brand.toLowerCase() + " "))
      title = title.slice(brand.length + 1).trim();
    title = title.replace(/^UppaBaby\b/, "UPPAbaby");
    const url = feedText(body, "link").split("?")[0];
    if (!title || !url || seen.has(url)) continue; seen.add(url);
    const main = feedText(body, "image_link");
    const extras = [...body.matchAll(/<(?:[a-z]+:)?additional_image_link>([\s\S]*?)<\/(?:[a-z]+:)?additional_image_link>/g)]
      .map((m) => m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim())
      .filter((u, i, a) => u && u !== main && a.indexOf(u) === i);
    const cat = feedText(body, "product_type").replace(/\s+/g, " ")
      .replace(/\s*>\s*/g, " > ").replace(/^> | >$/g, "");
    const price = parseFloat(feedText(body, "price").replace(/[^0-9.]/g, "")) || 0;
    products.push([title, price, url, main, brand, cat,
      feedText(body, "availability"), extras]);
  }
  return products;
}

// True inventory (Mike Dec 29 2026): Lightspeed eCom API key limit
// is 3 and all 3 are in use (Price Match Discounts, AdVision
// replacement, ZD #1643867), so REUSE the existing Price Match key
// already in Supabase secrets (LIGHTSPEED_ECOM_API_KEY/SECRET).
// No new key, nothing deleted. Read-only GETs only:
//   products.json?limit=250&page=N&fields=id,url,title
//   variants.json?limit=250&page=N&fields=id,title,stockLevel,stockTracking,product
// Variant stockTracking: disabled=no tracking, enabled=tracking no
// backorders, indicator=tracking allow backorders (Lightspeed docs).
// Product status: any qty>0 or untracked = in store; else any
// indicator = backorder; else out. Permission failure (key may be
// discounts-only) is stored + shown in staff, old stock kept.
async function ecomStockApi(path: string): Promise<any> {
  if (!ECOM_API_KEY || !ECOM_API_SECRET)
    throw new Error("Lightspeed eCom key/secret not in Supabase secrets (LIGHTSPEED_ECOM_API_KEY/SECRET).");
  const r = await fetchTimeout(`${ECOM_API_BASE}/${path}`, {
    headers: { Accept: "application/json",
      Authorization: "Basic " + btoa(`${ECOM_API_KEY}:${ECOM_API_SECRET}`) },
  }, 30000).catch(() => null);
  const data = r ? await r.json().catch(() => null) : null;
  if (!r || !r.ok) {
    const msg = clean(data?.error?.message ?? data?.message ??
      (typeof data?.error === "string" ? data.error : ""), 240);
    throw new Error(`Lightspeed inventory read failed${r ? " (" + r.status + ")" : ""}${msg ? ": " + msg : ""}` +
      (r && (r.status === 401 || r.status === 403)
        ? " — the Price Match key may not have Products/Variants read permission. In eCom Settings > Developers > API keys, edit 'Price Match Discounts' and add read permission (no new key needed)."
        : ""));
  }
  return data;
}
async function ecomStockPages(resource: string, fields: string): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= 60; page++) {
    const data = await ecomStockApi(
      `${resource}.json?limit=250&page=${page}&fields=${fields}`);
    const items = asArray(data?.[resource] ?? data?.[resource.replace(/s$/, "")]);
    out.push(...items);
    if (items.length < 250) break;
    if (page === 60) throw new Error(`Lightspeed ${resource} list too large (>${out.length}); stock kept as-is.`);
  }
  return out;
}
const stockSlug = (url: unknown) => clean(url, 500).toLowerCase()
  .split("?")[0].split("/").filter(Boolean).pop()?.replace(/\.html$/i, "") ?? "";
// code: 2=in store, 1=backorder, 0=out, 3=untracked (treat as in)
function variantStockCode(v: any): [number, number] {
  const qty = Math.floor(Number(v?.stockLevel) || 0);
  const tracking = clean(v?.stockTracking, 20).toLowerCase();
  if (tracking === "disabled" || tracking === "false") return [3, qty];
  if (qty > 0) return [2, qty];
  if (tracking === "indicator") return [1, qty];
  return [0, qty];
}
async function fetchTrueStock() {
  const [products, variants] = await Promise.all([
    ecomStockPages("products", "id,url,title,visibility"),
    ecomStockPages("variants", "id,title,stockLevel,stockTracking,product,sku,ean"),
  ]);
  if (products.length < 1000 || variants.length < 1000)
    throw new Error(`Lightspeed inventory looked wrong (${products.length} products, ${variants.length} variants); stock kept as-is.`);
  const slugById = new Map<string, string>();
  const autoById = new Map<string, number>();
  for (const prod of products) {
    const slug = stockSlug(prod?.url);
    if (prod?.id && slug) slugById.set(String(prod.id), slug);
    // Cart qty cap (Mike Dec 31 2026): eCom visibility "auto" =
    // Visible when in stock. Only these cap qty at inventory;
    // always-visible never caps. Third element: 1=auto, 0=other.
    if (prod?.id) autoById.set(String(prod.id),
      ["auto", "s"].includes(clean(prod?.visibility, 20).toLowerCase()) ? 1 : 0);
  }
  const bySlug: Record<string, [number, number, number]> = {};
  const byVariant: Record<string, [number, number, number]> = {};
  // SKU search (Mike Dec 31 2026): feed has no variant SKU, so the
  // hourly true-stock refresh also indexes every variant sku+ean.
  // normCode -> [slug, variantId, label, displayCode, kind]
  const skuIndex: Record<string, any[]> = {};
  // Variant-name search (Mike Jan 1, 2027): every variant label,
  // [slug, variantId, label], deduped. Same hourly refresh.
  const variantIndex: any[] = [];
  const variantSeen = new Set<string>();
  const normCode = (x: any) => clean(x, 40).toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  const agg = new Map<string, { code: number; qty: number; auto: number }>();
  for (const v of variants) {
    if (!v?.id) continue;
    const [code, qty] = variantStockCode(v);
    const pid = String(v?.product?.resource?.id ?? v?.product?.id ??
      (typeof v?.product === "string" ? v.product.split("/").pop() : "") ?? "");
    byVariant[String(v.id)] = [code, qty, autoById.get(pid) ?? 0];
    const slug = slugById.get(pid);
    if (!slug) continue;
    const vLabel = clean(v?.title, 120);
    if (vLabel) {
      const vk = slug + "|" + String(v.id);
      if (!variantSeen.has(vk)) { variantSeen.add(vk);
        variantIndex.push([slug, String(v.id), vLabel]); }
    }
    for (const [raw, kind] of [[v?.sku, "SKU"], [v?.ean, "Barcode"]]) {
      const display = clean(raw, 40), key = normCode(raw);
      if (key.length >= 4 && !skuIndex[key])
        skuIndex[key] = [slug, String(v.id),
          clean(v?.title, 120), display, kind];
    }
    const cur = agg.get(slug) ?? { code: 0, qty: 0, auto: autoById.get(pid) ?? 0 };
    cur.qty += Math.max(0, qty);
    // in/untracked beats backorder beats out
    const rank = (c: number) => c === 1 ? 1 : c === 0 ? 0 : 2;
    if (rank(code) > rank(cur.code)) cur.code = code;
    agg.set(slug, cur);
  }
  let inCount = 0, backCount = 0, outCount = 0;
  for (const [slug, a] of agg) {
    bySlug[slug] = [a.code, a.qty, a.auto];
    if (a.code === 1) backCount++; else if (a.code === 0) outCount++; else inCount++;
  }
  if (agg.size < 1000)
    throw new Error(`Lightspeed inventory matched only ${agg.size} products; stock kept as-is.`);
  const skuCount = Object.keys(skuIndex).length;
  if (skuCount < 1000)
    throw new Error(`Lightspeed SKU index looked wrong (${skuCount} codes); stock kept as-is.`);
  if (variantIndex.length < 1000)
    throw new Error(`Lightspeed variant-name index looked wrong (${variantIndex.length} variants); stock kept as-is.`);
  return { stock: { p: bySlug, v: byVariant, skuIndex, variantIndex },
    skuCount, variantNameCount: variantIndex.length,
    productCount: agg.size, variantCount: Object.keys(byVariant).length,
    inCount, backCount, outCount };
}
async function saveTrueStock(staffName: string) {
  try {
    const s = await fetchTrueStock();
    const nowIso = new Date().toISOString();
    const { error } = await db.from("search_stock").upsert({
      id: 1, stock: s.stock, product_count: s.productCount,
      variant_count: s.variantCount, in_count: s.inCount,
      backorder_count: s.backCount, out_count: s.outCount,
      updated_at: nowIso, updated_by: staffName,
      last_error: null, last_error_at: null }, { onConflict: "id" });
    if (error) throw new Error("Stock save failed. Run the search stock SQL first.");
    return { ok: true as const, stockUpdatedAt: nowIso, stockBy: staffName,
      stockProducts: s.productCount, stockVariants: s.variantCount,
      stockIn: s.inCount, stockBackorder: s.backCount, stockOut: s.outCount,
      stockError: null, stockErrorAt: null };
  } catch (e: any) {
    const msg = clean(e?.message ?? e, 400) || "Inventory update failed.";
    const nowIso = new Date().toISOString();
    // Record the error for staff; keep last good stock untouched.
    // If the table itself is missing this update just no-ops.
    await db.from("search_stock").update(
      { last_error: msg, last_error_at: nowIso }).eq("id", 1);
    return { ok: false as const, stockError: msg, stockErrorAt: nowIso };
  }
}
async function staffSearchStockUpdate(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  if (await rateLimited(`search-stock:${ip}`, 6))
    return fail(req, "Too many inventory updates. Please wait a bit.", 429);
  const r = await saveTrueStock(staff.name);
  await audit("staff-search-stock-update", `search-stock:${ip}`,
    { by: staff.name, ok: r.ok, products: r.ok ? r.stockProducts : null });
  if (!r.ok) return fail(req, r.stockError, 502);
  return json(req, r);
}
// Hourly true-inventory auto-refresh (Mike Dec 29 2026: "How often
// will this update?"): Supabase pg_cron job search-stock-hourly
// (own-search-sample-dec29/search-stock-cron.sql) POSTs this action
// every hour, same cadence as the hourly feed rebuild. Gated by the
// EXISTING cron secret (x-gift-cron-secret header vs
// GIFT_DAILY_SUMMARY_SECRET, Vault gift_daily_summary_secret) --
// no new secret, never exposed. Blackout fail-closed inside, same
// as daily-summary/return-alert: on Shabbat/Yom Tov (or hebcal
// unreachable) it skips and the next hourly run after havdalah
// refreshes. Silent on success/skip; failure keeps last good stock
// and is recorded in search_stock.last_error for staff.
async function searchStockCron(req: Request) {
  const given = req.headers.get("x-gift-cron-secret") ?? "";
  if (!DAILY_SUMMARY_SECRET || !timingSafeEq(given, DAILY_SUMMARY_SECRET))
    return fail(req, GENERIC, 403);
  let blackout = true; // fail closed
  try { blackout = await dailySummaryBlackout(new Date()); }
  catch (e) { console.error("gift-money search-stock-cron blackout check failed", String(e).slice(0, 160)); }
  if (blackout) return json(req, { ok: true, skipped: "Shabbat/holiday blackout" });
  const r = await saveTrueStock("auto hourly");
  await audit("search-stock-cron", "search-stock-cron",
    { ok: r.ok, products: r.ok ? r.stockProducts : null });
  if (!r.ok) return fail(req, r.stockError, 502);
  return json(req, r);
}
async function staffSearchUpdateNow(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  if (await rateLimited(`search-update:${ip}`, 6))
    return fail(req, "Too many updates. Please wait a bit.", 429);
  const r = await fetch(SEARCH_FEED_URL,
    { headers: { Accept: "application/xml" }, signal: AbortSignal.timeout(30000) })
    .catch(() => null);
  if (!r?.ok) return fail(req, "Feed did not answer. Catalog kept as-is.", 502);
  const products = parseSearchFeed(await r.text());
  if (products.length < 2000)
    return fail(req, `Feed looked wrong (${products.length} products). Catalog kept as-is.`, 502);
  const nowIso = new Date().toISOString();
  const { error } = await db.from("search_catalog").upsert({
    id: 1, products, product_count: products.length,
    updated_at: nowIso, updated_by: staff.name }, { onConflict: "id" });
  if (error) { logDbError("search-update-now", error);
    return fail(req, "Update failed. Run the search rules SQL first.", 500); }
  // Update Now also refreshes true inventory (same reused key).
  // Inventory failure never blocks the catalog update; the error is
  // returned + stored so staff sees exactly what to fix.
  const stock = await saveTrueStock(staff.name);
  await audit("staff-search-update-now", `search-update:${ip}`,
    { by: staff.name, products: products.length, stockOk: stock.ok });
  return json(req, { ok: true, catalogCount: products.length,
    catalogUpdatedAt: nowIso, catalogBy: staff.name, ...stock,
    ...(stock.ok ? {} : { stockWarning: stock.stockError }) });
}


// ---------- daily search-word review (Mike Dec 29 2026) ----------
// "go over all the Search words daily and connect them to items
// they should be connected to": every day (pg_cron, blackout
// fail-closed inside) review last-7-day search terms that found
// nothing or got almost no clicks, match them against the real
// catalog, and:
//  - AUTO-APPLY only safe synonym expansions: typo (unique close
//    catalog word), compound/spacing (carseat -> car seat),
//    plural/singular, and a small known-word list (pram/pushchair
//    -> stroller, cot -> crib...) when the target really exists
//    in the catalog. Saved as normal synonym rules (created_by
//    "auto daily") so staff see/remove them in Search control.
//  - PIN suggestions (term -> best-matching product) are NEVER
//    auto-applied: they wait in search_suggestions for staff
//    Approve/Dismiss in Search control. Approve inserts the pin.
//  - Staff-blocked terms are always skipped; terms already pinned
//    or synonymed are skipped; dismissed suggestions are not
//    re-suggested for 30 days. No fake matches: a suggestion
//    needs real token overlap with a real catalog product.
// Counts of every run land in search_review_runs + staff UI.
const REVIEW_SAFE_WORDS: Record<string, string> = {
  pram: "stroller", pushchair: "stroller", buggy: "stroller",
  cot: "crib", carrycot: "bassinet", moses: "bassinet",
  highchair: "high chair", carseat: "car seat",
  playpen: "play yard", playard: "play yard",
  travelcot: "play yard", changer: "changing table",
  dressers: "dresser", cribs: "crib", strollers: "stroller",
};
const reviewNorm = (v: unknown) => topTermNorm(v);
const reviewTokens = (v: string) => reviewNorm(v).split(" ").filter((t) => t.length > 1);
function editDist(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 99;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1,
      dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}
// Pure matcher (unit-tested): events + catalog + rules -> plan.
function planSearchReview(events: any[], products: any[], rules: any[],
  dismissed: Set<string>) {
  const blocked = new Set<string>(), covered = new Set<string>();
  for (const r of rules ?? []) {
    const t = reviewNorm(r.term); if (!t) continue;
    if (r.kind === "block") blocked.add(t);
    if (r.kind === "pin" || r.kind === "synonym") covered.add(t);
  }
  // Catalog vocabulary: token -> product count; phrases for
  // compound matching; per-product token sets for pin scoring.
  const vocab = new Map<string, number>();
  const phrases = new Map<string, string>(); // compact -> spaced
  const prodToks: { name: string; url: string; toks: Set<string> }[] = [];
  for (const p of products ?? []) {
    const title = clean(p?.[0], 200), brand = clean(p?.[4], 80),
      cat = clean(p?.[5], 200), url = clean(p?.[2], 500);
    if (!title || !url) continue;
    const name = brand && !title.toLowerCase().startsWith(brand.toLowerCase())
      ? `${brand} ${title}` : title;
    const toks = new Set([...reviewTokens(name),
      ...reviewTokens(cat.replace(/>/g, " "))]);
    prodToks.push({ name, url, toks });
    for (const t of toks) vocab.set(t, (vocab.get(t) ?? 0) + 1);
    const words = reviewTokens(name);
    for (let i = 0; i + 1 < words.length; i++) {
      const pair = `${words[i]} ${words[i + 1]}`;
      phrases.set(pair.replace(/ /g, ""), pair);
    }
    for (const t of reviewTokens(cat.replace(/>/g, " ")))
      if (!phrases.has(t)) phrases.set(t, t);
  }
  for (const pair of ["car seat", "high chair", "play yard",
    "changing table", "travel system", "double stroller"])
    phrases.set(pair.replace(/ /g, ""), pair);
  const vocabWords = [...vocab.entries()].filter(([, n]) => n >= 3)
    .map(([w]) => w);
  // Aggregate terms.
  const agg = new Map<string, { searches: number; zero: number; clicks: number }>();
  for (const r of events ?? []) {
    const term = reviewNorm(r?.term);
    if (term.length < 2 || term.length > 40 || term.split(" ").length > 5) continue;
    if (/^\d+$/.test(term)) continue;
    const e = agg.get(term) ?? { searches: 0, zero: 0, clicks: 0 };
    if (r.kind === "search") { e.searches++; if (Number(r.result_count) === 0) e.zero++; }
    else if (r.kind === "click") e.clicks++;
    else continue;
    agg.set(term, e);
  }
  const synonyms: { term: string; value: string; reason: string }[] = [];
  const suggestions: any[] = [];
  let candidates = 0, skippedBlocked = 0;
  const safeTarget = (term: string): { value: string; reason: string } | null => {
    const compact = term.replace(/ /g, "");
    if (REVIEW_SAFE_WORDS[compact]) {
      const v = REVIEW_SAFE_WORDS[compact];
      if (v.split(" ").every((w) => (vocab.get(w) ?? 0) >= 3))
        return { value: v, reason: "known word for " + v };
    }
    if (!term.includes(" ") && phrases.has(compact) && phrases.get(compact) !== term)
      return { value: phrases.get(compact)!, reason: "spacing: " + phrases.get(compact) };
    // plural/singular of a real catalog word/phrase
    const sing = term.endsWith("ies") ? term.slice(0, -3) + "y"
      : term.endsWith("es") ? term.slice(0, -2)
      : term.endsWith("s") ? term.slice(0, -1) : "";
    if (sing && sing !== term && (vocab.get(sing) ?? 0) >= 3)
      return { value: sing, reason: "plural of " + sing };
    // typo: single token, unique close catalog word
    if (!term.includes(" ") && term.length >= 5 && !vocab.has(term)) {
      const maxD = term.length >= 8 ? 2 : 1;
      let best = "", bestD = 99, ties = 0;
      for (const w of vocabWords) {
        if (Math.abs(w.length - term.length) > maxD) continue;
        const d = editDist(term, w);
        if (d < bestD) { bestD = d; best = w; ties = 1; }
        else if (d === bestD) ties++;
      }
      if (best && bestD <= maxD && ties === 1)
        return { value: best, reason: `spelling of ${best}` };
    }
    return null;
  };
  for (const [term, e] of [...agg.entries()]
    .sort((a, b) => b[1].searches - a[1].searches)) {
    if (e.searches < 2) continue;
    const zeroRate = e.zero / e.searches;
    const clickRate = e.clicks / e.searches;
    if (!(zeroRate >= 0.5 || (e.searches >= 3 && clickRate < 0.1))) continue;
    if (blocked.has(term)) { skippedBlocked++; continue; }
    if (covered.has(term) || dismissed.has(term)) continue;
    candidates++;
    const safe = safeTarget(term);
    if (safe && safe.value !== term) {
      synonyms.push({ term, value: safe.value, reason: safe.reason });
      continue;
    }
    // Pin suggestion: best real product by token overlap.
    const toks = reviewTokens(term).filter((t) =>
      !["baby", "the", "for", "and", "with"].includes(t));
    if (!toks.length) continue;
    let best: any = null, bestScore = 0;
    for (const p of prodToks) {
      let score = 0;
      for (const t of toks) if (p.toks.has(t)) score += (vocab.get(t) ?? 0) <= 20 ? 3 : 1;
      if (score > bestScore) { bestScore = score; best = p; }
    }
    const need = toks.length === 1 ? 3 : Math.min(6, toks.length * 2);
    if (best && bestScore >= need)
      suggestions.push({ term, product_name: best.name,
        product_url: best.url, searches: e.searches,
        zero_searches: e.zero, clicks: e.clicks,
        reason: `${e.searches} searches, ${e.zero} no-result, ${e.clicks} clicks — closest catalog match` });
  }
  return { termsReviewed: agg.size, candidates, skippedBlocked,
    synonyms: synonyms.slice(0, 50), suggestions: suggestions.slice(0, 50) };
}
async function runSearchReview(by: string) {
  const since = new Date(Date.now() - 7 * 86400_000).toISOString();
  const { data: events, error: evErr } = await db.from("search_events")
    .select("kind,term,result_count,created_at").gte("created_at", since)
    .order("created_at", { ascending: false }).limit(50000);
  if (evErr) throw new Error("Search review failed. Run the search review SQL first.");
  const rules = await searchRulesAll();
  if (!rules) throw new Error("Search review failed. Run the search rules SQL first.");
  const { data: cat } = await db.from("search_catalog")
    .select("products").eq("id", 1).maybeSingle();
  let products = Array.isArray(cat?.products) ? cat.products : [];
  if (products.length < 2000) {
    const r = await fetch(SEARCH_FEED_URL,
      { headers: { Accept: "application/xml" }, signal: AbortSignal.timeout(30000) })
      .catch(() => null);
    if (!r?.ok) throw new Error("Feed did not answer. Review skipped, nothing changed.");
    products = parseSearchFeed(await r.text());
    if (products.length < 2000)
      throw new Error(`Feed looked wrong (${products.length} products). Review skipped.`);
  }
  const { data: prior, error: prErr } = await db.from("search_suggestions")
    .select("term,status,updated_at").limit(1000);
  if (prErr) throw new Error("Search review failed. Run the search review SQL first.");
  const cutoff = Date.now() - 30 * 86400_000;
  const dismissed = new Set((prior ?? [])
    .filter((s: any) => s.status === "dismissed" &&
      Date.parse(s.updated_at) > cutoff).map((s: any) => reviewNorm(s.term)));
  const pendingTerms = new Set((prior ?? [])
    .filter((s: any) => s.status === "pending").map((s: any) => reviewNorm(s.term)));
  const plan = planSearchReview(events ?? [], products, rules, dismissed);
  let applied = 0;
  if (plan.synonyms.length) {
    const rows = plan.synonyms.map((s) => ({ kind: "synonym", term: s.term,
      value: s.value, created_by: "auto daily",
      updated_at: new Date().toISOString() }));
    const { error } = await db.from("search_rules")
      .upsert(rows, { onConflict: "kind,term,value", ignoreDuplicates: true });
    if (error) { logDbError("search-review-synonyms", error); }
    else applied = rows.length;
  }
  const fresh = plan.suggestions.filter((s) => !pendingTerms.has(s.term));
  let created = 0;
  if (fresh.length) {
    const { error } = await db.from("search_suggestions").insert(
      fresh.map((s) => ({ ...s, status: "pending" })));
    if (error) { logDbError("search-review-suggestions", error); }
    else created = fresh.length;
  }
  const counts = { termsReviewed: plan.termsReviewed,
    candidates: plan.candidates, synonymsApplied: applied,
    suggestionsCreated: created, skippedBlocked: plan.skippedBlocked,
    by };
  const { error: runErr } = await db.from("search_review_runs").insert({
    terms_reviewed: counts.termsReviewed, candidates: counts.candidates,
    synonyms_applied: applied, suggestions_created: created,
    skipped_blocked: counts.skippedBlocked, ran_by: by });
  if (runErr) logDbError("search-review-run-log", runErr);
  await audit("search-review", "search-review", counts);
  return counts;
}
async function staffSearchReview(req: Request, b: any) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const { data: sugg, error } = await db.from("search_suggestions")
    .select("id,term,product_name,product_url,reason,searches,zero_searches,clicks,status,created_at")
    .eq("status", "pending").order("searches", { ascending: false }).limit(50);
  if (error) { logDbError("staff-search-review", error);
    return fail(req, "Daily search review is not set up yet. Run the search review SQL first.", 500); }
  const { data: runs } = await db.from("search_review_runs")
    .select("ran_at,terms_reviewed,candidates,synonyms_applied,suggestions_created,skipped_blocked,ran_by")
    .order("ran_at", { ascending: false }).limit(1);
  const { data: auto } = await db.from("search_rules")
    .select("term,value,updated_at").eq("kind", "synonym")
    .eq("created_by", "auto daily")
    .order("updated_at", { ascending: false }).limit(50);
  return json(req, { ok: true, suggestions: sugg ?? [],
    lastRun: runs?.[0] ?? null, autoSynonyms: auto ?? [] });
}
async function staffSearchReviewRun(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  if (await rateLimited(`search-review:${ip}`, 6))
    return fail(req, "Too many reviews. Please wait a bit.", 429);
  try {
    const counts = await runSearchReview(staff.name);
    return json(req, { ok: true, ...counts });
  } catch (e: any) {
    return fail(req, clean(e?.message ?? e, 300) || "Review failed.", 502);
  }
}
async function staffSearchSuggestionDecide(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const id = clean(b.id, 64);
  const approve = b.decision === "approve";
  if (!id || (!approve && b.decision !== "dismiss"))
    return fail(req, GENERIC, 400);
  const { data: s, error } = await db.from("search_suggestions")
    .select("*").eq("id", id).eq("status", "pending").maybeSingle();
  if (error || !s) return fail(req, "That suggestion was not found.", 404);
  if (approve) {
    const { error: pinErr } = await db.from("search_rules").upsert(
      { kind: "pin", term: s.term, value: s.product_url || s.product_name,
        created_by: staff.name, updated_at: new Date().toISOString() },
      { onConflict: "kind,term,value", ignoreDuplicates: true });
    if (pinErr) { logDbError("search-suggestion-pin", pinErr);
      return fail(req, "Pin save failed.", 500); }
  }
  const { error: upErr } = await db.from("search_suggestions").update({
    status: approve ? "approved" : "dismissed",
    reviewed_by: staff.name, updated_at: new Date().toISOString(),
  }).eq("id", id);
  if (upErr) return fail(req, "Save failed.", 500);
  await audit("staff-search-suggestion", `search-suggestion:${ip}`,
    { by: staff.name, term: s.term, decision: approve ? "approve" : "dismiss" });
  return json(req, { ok: true, decision: approve ? "approved" : "dismissed",
    term: s.term });
}
// Daily cron (search-review-cron.sql): same secret + blackout
// fail-closed pattern as search-stock-cron. Silent; staff see
// counts + suggestions in Search control.
async function searchReviewCron(req: Request) {
  const given = req.headers.get("x-gift-cron-secret") ?? "";
  if (!DAILY_SUMMARY_SECRET || !timingSafeEq(given, DAILY_SUMMARY_SECRET))
    return fail(req, GENERIC, 403);
  let blackout = true;
  try { blackout = await dailySummaryBlackout(new Date()); }
  catch (e) { console.error("gift-money search-review-cron blackout check failed", String(e).slice(0, 160)); }
  if (blackout) return json(req, { ok: true, skipped: "Shabbat/holiday blackout" });
  try {
    const counts = await runSearchReview("auto daily");
    return json(req, { ok: true, ...counts });
  } catch (e: any) {
    return fail(req, clean(e?.message ?? e, 300) || "Review failed.", 502);
  }
}

async function staffAdminVerify(req: Request, b: any, ip: string) {
  // Re-verify an admin username/password for sensitive staff views
  // (Today's gift total, Mike Dec 28 2026). Requires a live staff
  // session first; same lockout/rate limits as staff login.
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const username = clean(b.username, 30).toLowerCase();
  const password = String(b.password ?? "");
  if (!validUsername(username) || !password || password.length > 200)
    return fail(req, "Wrong admin username or password.", 403);
  if (await rateLimited(`gift-staff-login:${ip}`, 20))
    return fail(req, "Too many tries. Please wait.", 429);
  const { data: user } = await db.from("gift_staff_users").select("*")
    .eq("username", username).eq("active", true).maybeSingle();
  const check = await passwordHash(password, user?.password_salt);
  const locked = user?.locked_until && new Date(user.locked_until).getTime() > Date.now();
  if (!user || user.role !== "admin" || locked ||
      !timingSafeEq(check.hash, user.password_hash)) {
    if (user && !locked) {
      const fails = (user.failed_attempts ?? 0) + 1;
      await db.from("gift_staff_users").update({
        failed_attempts: fails >= STAFF_MAX_FAILS ? 0 : fails,
        locked_until: fails >= STAFF_MAX_FAILS
          ? new Date(Date.now() + STAFF_LOCK_MS).toISOString() : null,
        updated_at: new Date().toISOString(),
      }).eq("id", user.id);
    }
    await audit("gift-staff-admin-verify-wrong", `gift-staff-login:${ip}`,
      { username, by: staff.name });
    return fail(req, locked
      ? "Locked. Too many wrong tries — wait 15 minutes."
      : "Wrong admin username or password.", 403);
  }
  await db.from("gift_staff_users").update({ failed_attempts: 0,
    locked_until: null, updated_at: new Date().toISOString() }).eq("id", user.id);
  await audit("gift-staff-admin-verify", `gift-staff-audit:${ip}`,
    { by: staff.name, username });
  return json(req, { ok: true, admin: true, employeeName: user.display_name });
}

async function staffLogout(req: Request, b: any) {
  const t = clean(b.staffToken, 80);
  if (t) await db.from("gift_staff_sessions").delete()
    .eq("token_hash", await sha256(t));
  return json(req, { ok: true });
}
async function staffCreateUser(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff || staff.role !== "admin")
    return fail(req, "Only an admin can add staff logins.", 403);
  const username = clean(b.newUsername, 30).toLowerCase();
  const name = clean(b.newName, 60);
  const password = String(b.newPassword ?? "");
  const role = b.newRole === "admin" ? "admin" : "staff";
  if (!validUsername(username))
    return fail(req, "Username: 3-30 letters, numbers, dot, dash or underscore.", 400);
  if (!name) return fail(req, "Enter the worker's name.", 400);
  if (password.length < 8 || password.length > 200)
    return fail(req, "Password must be at least 8 characters.", 400);
  const { salt, hash } = await passwordHash(password);
  const { error } = await db.from("gift_staff_users").upsert({
    username, display_name: name, password_salt: salt, password_hash: hash,
    role, active: true, failed_attempts: 0, locked_until: null,
    updated_at: new Date().toISOString(),
  }, { onConflict: "username" });
  if (error) { logDbError("staff-create-user", error); return fail(req, GENERIC, 500); }
  // Password reset kills that worker's live sessions.
  await db.from("gift_staff_sessions").delete().eq("username", username);
  await audit("gift-staff-user-saved", `gift-staff-audit:${ip}`,
    { by: staff.name, username, role });
  return json(req, { ok: true, message: `Login saved for ${name} (${username}).` });
}
// Mike Dec 21 2026: marking text sent updated text_status but the
// red "Text waiting in staff queue" line stayed, because that line
// lives in the error field written at fulfilment. Strip that one
// sentence whenever the text is sent; keep any other error text.
const TEXT_WAITING_ERROR = "Text waiting in staff queue (manual provider).";
const stripTextWaitingError = (error: any): string | null => {
  const cleaned = String(error ?? "").split(TEXT_WAITING_ERROR).join(" ")
    .replace(/\s+/g, " ").trim();
  return cleaned || null;
};
const staffOrderView = (o: any) => ({
  id: o.id, code: o.public_code, status: o.status,
  recipientName: o.recipient_name, recipientPhone: o.recipient_phone,
  buyerName: o.buyer_name, buyerPhone: o.buyer_phone,
  buyerEmail: o.buyer_email ?? null, hasBuyerEmail: !!o.buyer_email,
  fromName: o.from_name, message: o.message, amount: money(o.amount_cents),
  amountCents: o.amount_cents, noteStatus: o.note_status,
  paymentMethod: o.payment_method ?? "stripe",
  paymentAmount: money(o.payment_amount_cents ?? o.amount_cents),
  fee: money(o.fee_cents ?? 0),
  manualClaimedAt: o.manual_claimed_at ?? null,
  manualConfirmedBy: o.manual_confirmed_by ?? null,
  manualLastCheckedAt: o.manual_last_checked_at ?? null,
  manualLastCheckedBy: o.manual_last_checked_by ?? null,
  textStatus: o.text_status, textProvider: o.text_provider,
  lsSaleId: o.ls_sale_id,
  error: ["sent", "manual_sent"].includes(o.text_status)
    ? stripTextWaitingError(o.error) : o.error,
  createdAt: o.created_at,
  checkoutCode: o.checkout_code ?? null,
  ...enteredIpView(o.entered_ip),
  paidAt: o.paid_at, fulfilledAt: o.fulfilled_at,
  archived: !!o.archived_at, archivedAt: o.archived_at ?? null,
  archivedBy: o.archived_by ?? null,
  textPreview: recipientText(o),
});
async function staffSearch(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  // No shared gift-staff IP rate limit (an): signed-in staff only.
  // loadAll audits burned 3 counts/load toward 120/hr, blanking all boxes.
  const q = clean(b.query, 80);
  const qDigits = digits(q);
  const showArchived = b.showArchived === true;
  const archivedOnly = b.archivedOnly === true;
  let query = db.from("gift_money_orders").select("*")
    .order("created_at", { ascending: false }).limit(50);
  if (archivedOnly) query = query.not("archived_at", "is", null);
  else if (!showArchived) query = query.is("archived_at", null);
  // "Group" in the staff Status filter is not an order status: a completed
  // group gift is a normal order with payment_method 'group'.
  const statusFilter = clean(b.status, 30);
  if (statusFilter === "group") query = query.eq("payment_method", "group");
  else if (statusFilter) query = query.eq("status", statusFilter);
  const { data, error } = await query;
  if (error) { logDbError("staff-search", error); return fail(req, GENERIC, 500); }
  const rows = (data ?? []).filter((o: any) => {
    if (!q) return true;
    const hay = [o.public_code, o.recipient_name, o.buyer_name, o.from_name]
      .join(" ").toLowerCase();
    return hay.includes(q.toLowerCase()) ||
      (qDigits.length >= 4 && (o.recipient_phone.endsWith(qDigits) || o.buyer_phone.endsWith(qDigits)));
  });
  await audit("gift-staff-search", `gift-staff-audit:${ip}`, { by: staff.name, results: rows.length });
  const views = rows.map(staffOrderView);
  await enrichEnteredGeo(views);
  return json(req, { ok: true, orders: views });
}
// Staff-only balance check (Mike Dec 21, 2026). Same staff session
// auth as staff-search; public balance lookup stays test-only.
// Mike correction Dec 21: cell OR last name, either one is enough;
// both together narrow. Returns a matches list (full name is fine
// here, staff-only page), capped at 20 rows.
async function staffBalanceMatches(cell: string, lastName: string) {
  const lastTokens = lastName.split(" ").filter(Boolean);
  const exact = (rows: any[]) => rows.filter((c) =>
    (!cell || customerPhones(c).some((p: any) => phoneDigits(p.number) === cell)) &&
    (!lastTokens.length ||
      lastTokens.every((t) => searchableName(c).split(" ").includes(t))));
  const base = `Customer.json?load_relations=["Contact"]&archived=false&limit=100&`;
  let fetched: CustomerFetch = { customers: [], pages: 0, failures: 0, truncated: false };
  let matches: any[] = [];
  if (cell) {
    const urls = ["Contact.mobile", "Contact.phoneHome", "Contact.phoneWork"]
      .map((f) => `${base}${f}=${likePattern(`%${cell.slice(-4)}%`)}`);
    fetched = await fetchCustomerPages(urls, 5, (rows) => exact(rows).length > 20);
    matches = exact(fetched.customers);
  }
  if (!matches.length && lastTokens.length) {
    const byName = ["lastName", "firstName", "company"]
      .map((f) => `${base}${f}=${likeValue(lastTokens[lastTokens.length - 1])}`);
    const got = await fetchCustomerPages(byName, 5, (rows) => exact(rows).length > 20);
    matches = exact(got.customers);
    fetched = { customers: got.customers, pages: fetched.pages + got.pages,
      failures: got.failures, truncated: got.truncated };
  }
  if (!matches.length && (fetched.failures || fetched.truncated)) {
    const scan = await fetchCustomerPages(
      [`Customer.json?load_relations=["Contact"]&archived=false&limit=100`],
      20, (rows) => exact(rows).length > 20);
    matches = exact(scan.customers);
    fetched = { customers: scan.customers, pages: fetched.pages + scan.pages,
      failures: scan.failures, truncated: scan.truncated };
  }
  if (matches.length > 20) return { error: "too_many" };
  if (!matches.length && (fetched.failures || fetched.truncated))
    return { error: "unavailable" };
  if (!matches.length) return { error: "no_match" };
  if (!cell && fetched.truncated) return { error: "too_many" };
  // Both given: one combined row, as the public test lookup does
  // (couples/duplicates sharing cell + last name). One given:
  // separate rows, combining only duplicate records with the same
  // full name and same cell.
  const groups = new Map<string, any[]>();
  if (cell && lastTokens.length) {
    groups.set("combined", matches.slice(0, 8));
  } else {
    for (const m of matches) {
      const phone = bestPhone(m);
      const key = phone
        ? `${normalizeName(fullName(m))}|${phone}`
        : `id:${m.customerID}`;
      const g = groups.get(key) ?? [];
      if (g.length < 8) g.push(m);
      groups.set(key, g);
    }
  }
  if (groups.size > 20) return { error: "too_many" };
  const rows = [];
  for (const g of groups.values()) {
    let signedCents = 0;
    for (const m of g)
      signedCents += await readCreditSignedCents(String(m.customerID));
    const balanceCents = Math.max(0, signedCents);
    const owedCents = Math.max(0, -signedCents);
    const phone = bestPhone(g[0]);
    rows.push({
      displayName: fullName(g[0]) || "Customer",
      phoneLast4: phone ? phone.slice(-4) : "",
      balanceCents, balance: money(balanceCents),
      owedCents, owed: money(owedCents),
      accountCount: g.length,
      status: owedCents > 0 ? "owed" : balanceCents > 0 ? "available" : "zero",
    });
  }
  rows.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return { matches: rows, asOf: new Date().toISOString() };
}
async function staffBalanceLookup(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  // No shared gift-staff IP rate limit (an): signed-in staff only.
  // loadAll audits burned 3 counts/load toward 120/hr, blanking all boxes.
  const cellRaw = digits(b.cell);
  const cell = cellRaw.length === 11 && cellRaw.startsWith("1")
    ? cellRaw.slice(1) : cellRaw;
  const lastName = normalizeName(b.lastName);
  if (cell && cell.length !== 10)
    return fail(req, "Cell number must be 10 digits, or leave it blank and use last name.");
  if (lastName && lastName.length < 2)
    return fail(req, "Last name is too short, or leave it blank and use cell number.");
  if (!cell && !lastName)
    return fail(req, "Enter a cell number or a last name — either one is enough.");
  await audit("gift-staff-balance-lookup", `gift-staff-audit:${ip}`,
    { by: staff.name, kind: cell && lastName ? "both" : cell ? "cell" : "last_name" });
  const r: any = await staffBalanceMatches(cell, lastName);
  if (r.error === "too_many")
    return fail(req, "Too many customers with that last name. Add the cell number to narrow it down.", 400);
  if (r.error === "unavailable")
    return fail(req, "Balance check is not working right now. Try again in a minute.", 502);
  if (r.error === "no_match")
    return fail(req, "No customer matched. Check the cell number or last name and try again.", 404);
  return json(req, { ok: true, ...r });
}
// ---------- staff registry backend (Mike Dec 22 2026) ----------
// Gift registries for staff, behind the SAME gift staff login/session
// as staff-search. Registry data lives in the same Supabase project
// (registries.items jsonb + profiles.phone); the service key stays
// server-side here, never in the page. The ONLY write is archive/
// unarchive (registries.archived_at/archived_by, Mike Dec 22 2026):
// it hides a registry from the staff default list + stats only. The
// parents' registry, guest link/search, and items never change.
// Pre-migration safe: if the archived columns do not exist yet, the
// list/detail still load (archiveReady:false) and archive reports
// setup pending instead of breaking.
const regMoney = (cents: number) => money(Math.round(cents));
function registryItemView(it: any) {
  const qty = Math.max(1, Math.min(99, Math.floor(Number(it?.qty) || 1)));
  const priceCents = Math.max(0, Math.round((Number(it?.price) || 0) * 100));
  const purchased = it?.purchased === true;
  const httpsOnly = (u: any) => {
    const s = clean(u, 500);
    return /^https:\/\//i.test(s) ? s : "";
  };
  return {
    id: clean(it?.id, 80), name: clean(it?.name, 200) || "Item",
    priceCents, price: regMoney(priceCents), qty,
    totalCents: priceCents * qty, total: regMoney(priceCents * qty),
    purchased, purchasedQty: purchased ? qty : 0,
    neededQty: purchased ? 0 : qty,
    by: purchased ? clean(it?.by, 120) : "",
    must: it?.must === true, group: it?.group === true,
    giftCard: it?.giftCard === true,
    link: httpsOnly(it?.link), image: httpsOnly(it?.image),
  };
}
function registrySummary(r: any, profile: any, email: string) {
  const items = (Array.isArray(r.items) ? r.items : []).map(registryItemView);
  const sum = (f: (i: any) => number) => items.reduce((a, i) => a + f(i), 0);
  const phone = digits(profile?.phone);
  return {
    code: clean(r.short_code, 20), parents: clean(r.parents, 160),
    firstName: clean(r.first_name, 80),
    partnerFirstName: clean(r.partner_first_name, 80),
    lastName: clean(r.last_name, 80),
    dueDate: r.due_date ?? null, baby: clean(r.baby, 80),
    searchable: r.searchable !== false,
    archived: !!r.archived_at, archivedAt: r.archived_at ?? null,
    archivedBy: clean(r.archived_by, 80),
    phone: phone.length === 10 ? phone : "",
    phoneLast4: phone.length >= 4 ? phone.slice(-4) : "",
    email: clean(email, 160),
    createdAt: r.created_at, updatedAt: r.updated_at,
    itemCount: items.length,
    wantedQty: sum((i) => i.qty),
    purchasedQty: sum((i) => i.purchasedQty),
    neededQty: sum((i) => i.neededQty),
    totalCents: sum((i) => i.totalCents),
    purchasedCents: sum((i) => i.purchased ? i.totalCents : 0),
    neededCents: sum((i) => i.purchased ? 0 : i.totalCents),
    items,
  };
}
async function registryOwnerEmails(ownerIds: string[]): Promise<Map<string, string>> {
  // Email lives in auth.users; service-key admin API, fail-soft so a
  // hiccup there never blocks the registry list itself.
  const out = new Map<string, string>();
  try {
    const wanted = new Set(ownerIds);
    for (let page = 1; page <= 5 && out.size < wanted.size; page++) {
      const { data, error } = await db.auth.admin.listUsers({ page, perPage: 200 });
      if (error || !data?.users?.length) break;
      for (const u of data.users)
        if (wanted.has(u.id) && u.email) out.set(u.id, u.email);
      if (data.users.length < 200) break;
    }
  } catch (e) { console.error("gift-money registry-emails", String(e).slice(0, 200)); }
  return out;
}
const REGISTRY_COLS =
  "id,owner_id,short_code,parents,first_name,partner_first_name,last_name,due_date,baby,searchable,items,created_at,updated_at";
const REGISTRY_COLS_ARCHIVE = REGISTRY_COLS + ",archived_at,archived_by";
const archiveColsMissing = (e: any) => !!e &&
  (e.code === "42703" || e.code === "PGRST204" ||
   /archived_(at|by)/.test(String(e.message ?? "")));
async function loadRegistries(limit: number) {
  let archiveReady = true;
  let { data, error } = await db.from("registries")
    .select(REGISTRY_COLS_ARCHIVE)
    .order("created_at", { ascending: false }).limit(limit);
  if (archiveColsMissing(error)) {
    archiveReady = false;
    ({ data, error } = await db.from("registries").select(REGISTRY_COLS)
      .order("created_at", { ascending: false }).limit(limit));
  }
  if (error) { logDbError("staff-registries", error); return null; }
  const rows = data ?? [];
  const ownerIds = [...new Set(rows.map((r: any) => r.owner_id).filter(Boolean))];
  const profiles = new Map<string, any>();
  if (ownerIds.length) {
    const { data: ps, error: pErr } = await db.from("profiles")
      .select("id,phone").in("id", ownerIds);
    logDbError("staff-registry-profiles", pErr);
    for (const p of ps ?? []) profiles.set(p.id, p);
  }
  const emails = await registryOwnerEmails(ownerIds);
  return { archiveReady, summaries: rows.map((r: any) =>
    registrySummary(r, profiles.get(r.owner_id), emails.get(r.owner_id) ?? "")) };
}
async function staffRegistries(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  // No shared gift-staff IP rate limit (an): signed-in staff only.
  // loadAll audits burned 3 counts/load toward 120/hr, blanking all boxes.
  const loaded = await loadRegistries(500);
  if (!loaded) return fail(req, GENERIC, 500);
  const all = loaded.summaries;
  const q = clean(b.query, 80).toLowerCase();
  const qDigits = digits(q);
  const rows = all.filter((r: any) => {
    if (!q) return true;
    const hay = [r.code, r.parents, r.firstName, r.partnerFirstName,
      r.lastName, r.baby, r.email, r.dueDate ?? ""].join(" ").toLowerCase();
    return hay.includes(q) ||
      (qDigits.length >= 4 && r.phone.endsWith(qDigits));
  });
  await audit("gift-staff-registries", `gift-staff-audit:${ip}`,
    { by: staff.name, results: rows.length });
  // Stats count active registries only; archived hide from the
  // default list/stats and show under the Archived filter.
  const active = all.filter((r: any) => !r.archived);
  const stats = {
    registries: active.length,
    wantedQty: active.reduce((a: number, r: any) => a + r.wantedQty, 0),
    purchasedQty: active.reduce((a: number, r: any) => a + r.purchasedQty, 0),
    purchasedCents: active.reduce((a: number, r: any) => a + r.purchasedCents, 0),
    neededQty: active.reduce((a: number, r: any) => a + r.neededQty, 0),
  };
  // List rows carry totals only; full items come from detail action.
  return json(req, { ok: true, stats, truncated: all.length >= 500,
    archiveReady: loaded.archiveReady,
    archivedCount: all.length - active.length,
    registries: rows.map(({ items, ...rest }: any) => rest) });
}
async function staffRegistryDetail(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  // No shared gift-staff IP rate limit (an): signed-in staff only.
  // loadAll audits burned 3 counts/load toward 120/hr, blanking all boxes.
  const code = clean(b.code, 20).toUpperCase();
  if (!/^[A-Z0-9]{4,10}$/.test(code))
    return fail(req, "Registry code is not right.", 400);
  let archiveReady = true;
  let { data, error } = await db.from("registries")
    .select(REGISTRY_COLS_ARCHIVE).eq("short_code", code).maybeSingle();
  if (archiveColsMissing(error)) {
    archiveReady = false;
    ({ data, error } = await db.from("registries").select(REGISTRY_COLS)
      .eq("short_code", code).maybeSingle());
  }
  if (error) { logDbError("staff-registry-detail", error); return fail(req, GENERIC, 500); }
  if (!data) return fail(req, "Registry not found.", 404);
  const { data: profile } = await db.from("profiles")
    .select("id,phone").eq("id", data.owner_id).maybeSingle();
  const emails = await registryOwnerEmails([data.owner_id]);
  await audit("gift-staff-registry-detail", `gift-staff-audit:${ip}`,
    { by: staff.name, code });
  return json(req, { ok: true, archiveReady,
    registry: registrySummary(data, profile, emails.get(data.owner_id) ?? "") });
}
async function staffRegistryArchive(req: Request, b: any, ip: string,
    archiving: boolean) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  // No shared gift-staff IP rate limit (an): signed-in staff only.
  // loadAll audits burned 3 counts/load toward 120/hr, blanking all boxes.
  const code = clean(b.code, 20).toUpperCase();
  if (!/^[A-Z0-9]{4,10}$/.test(code))
    return fail(req, "Registry code is not right.", 400);
  const { data: reg, error: readErr } = await db.from("registries")
    .select("id,short_code,archived_at").eq("short_code", code).maybeSingle();
  if (archiveColsMissing(readErr))
    return fail(req,
      "Archive is not set up yet. The one-time database update still needs to run.", 503);
  if (readErr) { logDbError("staff-registry-archive-read", readErr);
    return fail(req, GENERIC, 500); }
  if (!reg) return fail(req, "Registry not found.", 404);
  if (archiving && reg.archived_at)
    return json(req, { ok: true, code, archived: true,
      message: "Already archived." });
  if (!archiving && !reg.archived_at)
    return json(req, { ok: true, code, archived: false,
      message: "Not archived." });
  const { error: updErr } = await db.from("registries").update({
      archived_at: archiving ? new Date().toISOString() : null,
      archived_by: archiving ? staff.name : null,
    }).eq("id", reg.id);
  if (archiveColsMissing(updErr))
    return fail(req,
      "Archive is not set up yet. The one-time database update still needs to run.", 503);
  if (updErr) { logDbError("staff-registry-archive", updErr);
    return fail(req, GENERIC, 500); }
  await audit(archiving ? "gift-staff-registry-archived"
                        : "gift-staff-registry-unarchived",
    `gift-staff-audit:${ip}`, { by: staff.name, code });
  return json(req, { ok: true, code, archived: archiving,
    message: archiving
      ? "Archived. Hidden from the staff list and stats; the registry link still works."
      : "Unarchived. Back on the staff list." });
}
// ---------- quote -> registry (Mike Dec 31 2026, "Make live") ----------
// Staff page box (registry-staff.html): find a Lightspeed Retail
// quote by number + customer cell (same verify as kiosk find-quote),
// preview its items, then add the checked items to an existing
// registry or a new one. Decisions Mike had not picked, using the
// sample's recommendations: quote line prices (not regular price),
// already-on-registry items are skipped and reported (running the
// same quote twice adds nothing the second time), new registry =
// claim link (customer sets their own password; staff never set it
// and never see it). New needs the customer's email: the registry
// account is an email login, and a second registry under an email
// that already has one would be invisible on the registry site
// (it opens the first), so that case stops and staff add to the
// existing registry instead. The quote itself is only READ here:
// nothing is sold, charged, or changed in Lightspeed.
// Item matching to the website is against the search catalog:
// exact title, or the unique longest catalog title that is a
// word-boundary prefix of the quote name. Retail quote names add
// the variant after the catalog title (Mike Dec 31 2026, quote
// #2681: "Bugaboo Donkey 6 Stroller Black Chassis/Moon Grey" and
// "Bugaboo Fox 5 Renew Complete Stroller Black/Deep Indigo/Deep
// Indigo" showed "Not on website" while the catalog titles stop
// before the color). Ties only break on an exact price match;
// anything still ambiguous gets no link, never a guess.
// Unmatched / in-store-only items add as name + quote price with
// no link and are flagged in the preview, unchecked by default.
const quoteNormTitle = (s: unknown) => clean(s, 300).toLowerCase()
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
async function quoteCatalogMatch(): Promise<any[]> {
  const entries: any[] = [];
  const { data, error } = await db.from("search_catalog")
    .select("products").eq("id", 1).maybeSingle();
  logDbError("quote-registry-catalog", error);
  for (const p of Array.isArray(data?.products) ? data.products : []) {
    // [title, price, url, image, brand, cat, availability, extras]
    const title = clean(p?.[0], 300), brand = clean(p?.[4], 80);
    const url = clean(p?.[2], 500);
    if (!title || !url) continue;
    const slug = stockSlug(url);
    if (!slug) continue;
    const keys = [...new Set([quoteNormTitle(title),
      brand ? quoteNormTitle(`${brand} ${title}`) : ""])].filter(Boolean);
    if (!keys.length) continue;
    entries.push({ slug, keys,
      priceCents: Math.max(0, Math.round((Number(p?.[1]) || 0) * 100)),
      image: /^https:\/\//i.test(clean(p?.[3], 500))
        ? clean(p[3], 500) : "" });
  }
  return entries;
}
function quoteCatalogPick(entries: any[], name: string,
    priceCents: number): any {
  const q = quoteNormTitle(name);
  if (!q) return null;
  const uniq = (list: any[]) =>
    [...new Map(list.map((e: any) => [e.slug, e])).values()];
  const settle = (hits: any[]) => {
    const u = uniq(hits);
    if (u.length === 1) return u[0];
    // Same title/prefix on several products: only an exact price
    // match on exactly one of them may break the tie.
    const priced = u.filter((e: any) =>
      priceCents > 0 && e.priceCents === priceCents);
    return priced.length === 1 ? priced[0] : null;
  };
  const exact = settle(entries.filter((e: any) => e.keys.includes(q)));
  if (exact) return exact;
  // Variant suffix: catalog title is a word-boundary prefix of the
  // quote name ("... Black Chassis" + "/Moon Grey"). Longest such
  // title wins, so "Donkey 6 Stroller Black Chassis" beats any
  // shorter Donkey title; a tie at the longest length is settled
  // by price or not at all.
  let best = 0;
  const scored: any[] = [];
  for (const e of entries) {
    const len = Math.max(0, ...e.keys
      .filter((k: string) => q.startsWith(k + " "))
      .map((k: string) => k.length));
    if (!len) continue;
    if (len > best) { best = len; scored.length = 0; }
    if (len === best) scored.push(e);
  }
  return best ? settle(scored) : null;
}
async function loadStaffQuote(quoteNumber: string, cell: string) {
  // Returns {quoteNumber, customerName, discountCents, items} or null
  // when the quote is missing/archived or the cell does not match
  // the quote's customer (generic no-match, like find-quote).
  const d = await ls(`Quote/${quoteNumber}.json`, {}, "quote-registry-quote")
    .catch(() => null);
  if (!d?.Quote || !notArchived(d.Quote) || !d.Quote.saleID) return null;
  const sd = await ls(
    `Sale/${d.Quote.saleID}.json?load_relations=["SaleLines","SaleLines.Item","Customer"]`,
    {}, "quote-registry-sale").catch(() => null);
  const sale = sd?.Sale;
  if (!sale) return null;
  const customerID = String(sale.customerID ?? "");
  let verified = false;
  if (customerID) {
    const cd = await ls(`Customer/${customerID}.json?load_relations=["Contact"]`,
      {}, "quote-registry-customer").catch(() => null);
    verified = !!cd?.Customer && customerPhones(cd.Customer)
      .some((p: any) => phoneDigits(p.number) === cell);
  }
  if (!verified) {
    // Kiosk-made quotes also verify against our own row (same
    // fallback find-quote uses for duplicate customer records).
    const { data: row } = await db.from("kiosk_quotes")
      .select("quote_id,customer_phone").eq("quote_id", quoteNumber)
      .maybeSingle();
    verified = !!row && digits(row.customer_phone) === cell;
  }
  if (!verified) return null;
  const cust = sale.Customer ?? {};
  const catalog = await quoteCatalogMatch();
  const items = asArray(sale.SaleLines?.SaleLine).map((l: any, i: number) => {
    const name = clean(l.Item?.description ?? l.description, 200) ||
      `Item ${clean(l.itemID, 20)}`;
    const qty = Math.max(1, Math.min(99, parseInt(l.unitQuantity) || 1));
    const priceCents = Math.max(0,
      Math.round((parseFloat(l.unitPrice ?? "0") || 0) * 100));
    const match = quoteCatalogPick(catalog, name, priceCents);
    return {
      index: i, itemID: String(l.itemID ?? ""), name, qty,
      priceCents, price: regMoney(priceCents),
      matched: !!match,
      link: match ? `https://product.mystrollers.com/${match.slug}.html` : "",
      image: match?.image ?? "",
    };
  }).filter((it: any) => it.priceCents > 0 || it.name);
  return {
    quoteNumber,
    customerName: [cust.firstName, cust.lastName]
      .map((x: any) => clean(x, 80)).filter(Boolean).join(" "),
    discountCents: Math.max(0,
      Math.round((parseFloat(sale.calcDiscount ?? "0") || 0) * 100)),
    items,
  };
}
const QUOTE_NO_MATCH =
  "No quote found. Check the quote number and customer cell.";
async function staffQuoteLookup(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const quoteNumber = clean(b.quoteNumber, 20).replace(/\D/g, "");
  const cell = digits(b.cell);
  if (!quoteNumber || cell.length !== 10)
    return fail(req, "Enter the quote number and the customer's 10-digit cell.");
  if (await rateLimited(`quote-registry-lookup:${ip}`, 60))
    return fail(req, "Too many tries. Please wait a little.", 429);
  const quote = await loadStaffQuote(quoteNumber, cell);
  await audit("gift-staff-quote-lookup", `quote-registry-lookup:${ip}`,
    { by: staff.name, quoteNumber, found: !!quote });
  if (!quote) return fail(req, QUOTE_NO_MATCH, 404);
  if (!quote.items.length)
    return fail(req, "That quote has no items on it.", 404);
  return json(req, { ok: true, quote });
}
async function staffQuoteToRegistry(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const quoteNumber = clean(b.quoteNumber, 20).replace(/\D/g, "");
  const cell = digits(b.cell);
  if (!quoteNumber || cell.length !== 10)
    return fail(req, "Enter the quote number and the customer's 10-digit cell.");
  if (await rateLimited(`quote-registry-add:${ip}`, 60))
    return fail(req, "Too many tries. Please wait a little.", 429);
  // Re-read the quote server-side: item names/prices/qty never come
  // from the page, only which line indexes staff checked.
  const quote = await loadStaffQuote(quoteNumber, cell);
  if (!quote) return fail(req, QUOTE_NO_MATCH, 404);
  const picked = new Set((Array.isArray(b.itemIndexes) ? b.itemIndexes : [])
    .map((n: any) => parseInt(n)).filter((n: number) => Number.isInteger(n)));
  const chosen = quote.items.filter((it: any) => picked.has(it.index));
  if (!chosen.length) return fail(req, "Check at least one item to add.");
  const mode = b.mode === "new" ? "new" : "existing";
  let reg: any = null, claimLink = "";
  if (mode === "existing") {
    const code = clean(b.code, 20).toUpperCase();
    if (!/^[A-Z0-9]{4,10}$/.test(code))
      return fail(req, "Pick the customer's registry first.");
    const { data, error } = await db.from("registries")
      .select("id,short_code,parents,items").eq("short_code", code)
      .maybeSingle();
    if (error) { logDbError("quote-registry-existing", error);
      return fail(req, GENERIC, 500); }
    if (!data) return fail(req, "Registry not found.", 404);
    reg = data;
  } else {
    const first = clean(b.firstName, 80), partner = clean(b.partnerFirstName, 80);
    const last = clean(b.lastName, 80), email = clean(b.email, 200).toLowerCase();
    const due = clean(b.dueDate, 10);
    if (!first || !last) return fail(req, "Enter the parent's first and last name.");
    if (!isEmail(email))
      return fail(req, "A new registry needs the customer's email — that is their registry login. Or add to their existing registry.");
    if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due))
      return fail(req, "Due date is not right.");
    // One registry per email: the registry site opens the first
    // registry for an account, so a second would never show.
    let existingUser: any = null;
    for (let page = 1; page <= 10 && !existingUser; page++) {
      const { data, error } = await db.auth.admin
        .listUsers({ page, perPage: 200 });
      if (error || !data?.users?.length) break;
      existingUser = data.users.find((u: any) =>
        clean(u.email, 200).toLowerCase() === email) ?? null;
      if (data.users.length < 200) break;
    }
    if (existingUser)
      return fail(req, "That email already has a registry account. Search their name above and add to their existing registry.", 409);
    const password = [...crypto.getRandomValues(new Uint8Array(24))]
      .map((x) => x.toString(16).padStart(2, "0")).join("");
    const { data: created, error: createErr } = await db.auth.admin
      .createUser({ email, password, email_confirm: true,
        user_metadata: { first_name: first, partner_first_name: partner,
          last_name: last, due_date: due, phone: cell } });
    if (createErr || !created?.user) {
      console.error("gift-money quote-registry create-user",
        String(createErr?.message ?? createErr).slice(0, 200));
      return fail(req, "Could not create the registry account. Check the email and try again.", 502);
    }
    const ownerId = created.user.id;
    await db.from("profiles").upsert({ id: ownerId, first_name: first,
      partner_first_name: partner, last_name: last, phone: cell,
      email_tips: false });
    const parents = partner ? `${first} & ${partner} ${last}` : `${first} ${last}`;
    const { data: inserted, error: insErr } = await db.from("registries")
      .insert({ owner_id: ownerId, parents, first_name: first,
        partner_first_name: partner, last_name: last,
        due_date: due || null, items: [] })
      .select("id,short_code,parents,items").single();
    if (insErr || !inserted) {
      logDbError("quote-registry-insert", insErr);
      return fail(req, GENERIC, 500);
    }
    reg = inserted;
    // Claim link: recovery link lands on the registry site's
    // set-password form. Staff copy/send it manually; if it
    // expires the customer uses "Forgot password" with this email.
    const { data: linkData, error: linkErr } = await db.auth.admin
      .generateLink({ type: "recovery", email,
        options: { redirectTo: "https://registry.mystrollers.com/#signin" } });
    if (linkErr) console.error("gift-money quote-registry claim-link",
      String(linkErr.message ?? linkErr).slice(0, 200));
    claimLink = clean(linkData?.properties?.action_link, 1000);
  }
  const existingItems = Array.isArray(reg.items) ? reg.items : [];
  const already = new Set(existingItems.flatMap((it: any) => [
    it?.link ? `link:${clean(it.link, 500).toLowerCase()}` : "",
    `name:${quoteNormTitle(it?.name)}`,
  ]).filter(Boolean));
  const added: any[] = [], skipped: string[] = [];
  for (const it of chosen) {
    const keys = [it.link ? `link:${it.link.toLowerCase()}` : "",
      `name:${quoteNormTitle(it.name)}`].filter(Boolean);
    if (keys.some((k) => already.has(k))) { skipped.push(it.name); continue; }
    keys.forEach((k) => already.add(k));
    added.push({
      id: Date.now().toString(36) +
        Math.random().toString(36).slice(2, 8) + added.length,
      name: it.name, price: it.priceCents / 100, qty: it.qty,
      link: it.link, image: it.image,
      must: false, group: false, purchased: false, by: "",
    });
  }
  if (added.length) {
    const { error: updErr } = await db.from("registries")
      .update({ items: [...existingItems, ...added] }).eq("id", reg.id);
    if (updErr) { logDbError("quote-registry-append", updErr);
      return fail(req, GENERIC, 500); }
  }
  await audit("gift-staff-quote-to-registry", `quote-registry-add:${ip}`,
    { by: staff.name, quoteNumber, code: reg.short_code, mode,
      added: added.length, skipped: skipped.length });
  return json(req, { ok: true, mode, code: reg.short_code,
    parents: reg.parents, added: added.length,
    addedNames: added.map((a: any) => a.name), skipped,
    claimLink: claimLink || undefined,
    registryUrl: `https://registry.mystrollers.com/r/${reg.short_code}` });
}
async function staffOrderAction(req: Request, b: any, ip: string, action: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const id = clean(b.orderId, 60);
  const { data: order } = await db.from("gift_money_orders").select("*").eq("id", id).maybeSingle();
  if (!order) return fail(req, "Gift not found.", 404);
  if (action === "staff-resend-receipt") {
    if ((order.payment_method ?? "stripe") === "group")
      return fail(req, "Group contributors get their own receipts — resend from the chip-in below.");
    if (!order.paid_at || !["paid", "fulfilling", "fulfilled", "needs_staff"].includes(order.status))
      return fail(req, "Receipt can be sent only after payment is confirmed.");
    // Archived paid gifts keep the button (Mike Dec 20). Staff may
    // enter the customer's email when none was entered at checkout;
    // it is saved on the gift for next time.
    const enteredEmail = clean(b.buyerEmail, 200);
    if (enteredEmail && !isEmail(enteredEmail))
      return fail(req, "Please check that email address.");
    const receiptEmail = enteredEmail || order.buyer_email;
    if (!receiptEmail)
      return fail(req, "No buyer email was entered for this gift. Enter the customer's email to send the receipt.");
    if (enteredEmail && enteredEmail !== order.buyer_email)
      await db.from("gift_money_orders").update({
        buyer_email: enteredEmail, updated_at: new Date().toISOString(),
      }).eq("id", id);
    const sent = await emailSingleBuyerReceipt(
      { ...order, buyer_email: receiptEmail }, order.status === "fulfilled", true);
    await audit("gift-receipt-resend-staff", `gift:${order.public_code}`, { by: staff.name, sent });
    return sent ? json(req, { ok: true, message: "Receipt resent to " + receiptEmail + "." })
      : fail(req, "Receipt did not send. Staff were emailed about it.", 502);
  }
  if (action === "staff-resend-text") {
    if (order.status !== "fulfilled")
      return fail(req, "Money is not in the account yet. Fix that first, then text.");
    const text = await sendRecipientText(order);
    await db.from("gift_money_orders").update({
      text_status: text.status, text_provider: text.provider,
      text_message_id: text.id ?? order.text_message_id,
      text_sent_at: text.status === "sent" ? new Date().toISOString() : order.text_sent_at,
      error: text.status === "sent" ? stripTextWaitingError(order.error)
        : text.status === "manual_pending"
          ? [stripTextWaitingError(order.error), TEXT_WAITING_ERROR].filter(Boolean).join(" ")
          : order.error,
      updated_at: new Date().toISOString(),
    }).eq("id", id);
    await audit("gift-text-resend", `gift:${order.public_code}`, { by: staff.name, status: text.status });
    return json(req, { ok: true, textStatus: text.status,
      message: text.status === "sent" ? "Text sent."
        : text.status === "manual_pending" ? "Copy the text below and send it from the store texting app, then tap Mark text sent."
        : "Text did not go. Check the cell number." });
  }
  if (action === "staff-mark-text-sent") {
    await db.from("gift_money_orders").update({
      text_status: "manual_sent", text_provider: "manual",
      text_sent_at: new Date().toISOString(),
      error: stripTextWaitingError(order.error),
      updated_at: new Date().toISOString(),
    }).eq("id", id);
    await audit("gift-text-manual-sent", `gift:${order.public_code}`, { by: staff.name });
    return json(req, { ok: true, message: "Marked as texted." });
  }
  if (action === "staff-cancel-order") {
    // Mike Dec 24 2026: cancel an unpaid gift entry (e.g. GM-GA7P)
    // instead of being stuck because Archive blocks action-needed
    // gifts. SAFE ONLY: pending_payment / manual_pending, never
    // paid, never deposited, never group. No refund is sent and no
    // money moves — a paid gift must be refunded by hand first.
    // Mike Dec 24 2026: pressing Cancel must ask for a code first.
    // Staff login is username/password now (PIN is bootstrap-only),
    // so the code is typing CANCEL; verified here, not just in UI.
    if (clean(b.confirmCode, 20).toUpperCase() !== "CANCEL")
      return fail(req, "Wrong code. Gift was NOT cancelled. Type CANCEL exactly.", 403);
    if ((order.payment_method ?? "stripe") === "group")
      return fail(req, "Group gifts cannot be cancelled here. Archive the group instead.", 409);
    if (order.status === "cancelled")
      return json(req, { ok: true, message: "Already cancelled.", order: staffOrderView(order) });
    const cancellable = (o: any) =>
      ["pending_payment", "manual_pending"].includes(o.status) &&
      !o.paid_at && !o.fulfilled_at && !o.ls_sale_id;
    if (!cancellable(order))
      return fail(req,
        `Cannot cancel here — status is ${order.status}. Cancel is only for unpaid gifts. ` +
        "No refund was sent. If money was taken, refund it by hand, then archive.", 409);
    const nowIso = new Date().toISOString();
    let siblings: any[] = [order];
    if (order.checkout_id) {
      const { data: sibs } = await db.from("gift_money_orders").select("*")
        .eq("checkout_id", order.checkout_id);
      siblings = sibs?.length ? sibs : [order];
      if (!siblings.every(cancellable))
        return fail(req,
          "Cannot cancel here — one gift bought together was already paid or deposited. " +
          "No refund was sent. Refund by hand first, then archive.", 409);
    }
    let q = db.from("gift_money_orders").update({
      status: "cancelled",
      archived_at: nowIso, archived_by: staff.name,
      error: `Cancelled by ${staff.name} — unpaid gift cancelled by staff. No money was added and no refund was sent.`,
      updated_at: nowIso,
    }).in("status", ["pending_payment", "manual_pending"])
      .is("paid_at", null).is("fulfilled_at", null).is("ls_sale_id", null);
    q = order.checkout_id ? q.eq("checkout_id", order.checkout_id) : q.eq("id", id);
    const { data: rows, error } = await q.select("*");
    if (error) { logDbError(action, error); return fail(req, GENERIC, 500); }
    const after = (rows ?? []).find((r: any) => r.id === id) ?? null;
    if (!after || (rows ?? []).length !== siblings.length)
      return fail(req,
        "This gift just changed (maybe payment arrived). Refresh and check before cancelling. No refund was sent.", 409);
    if (order.checkout_id)
      await db.from("gift_checkouts").update({
        status: "cancelled", archived_at: nowIso, archived_by: staff.name,
        updated_at: nowIso,
      }).eq("id", order.checkout_id)
        .in("status", ["pending_payment", "manual_pending"]);
    await audit("gift-cancelled-by-staff", `gift:${order.public_code}`,
      { by: staff.name, status: order.status, gifts: (rows ?? []).length,
        refundSent: false, confirmCodeEntered: true });
    return json(req, { ok: true,
      message: (rows ?? []).length > 1
        ? `Cancelled ${(rows ?? []).length} unpaid gifts bought together and archived them. No money was added and no refund was sent.`
        : `Cancelled ${order.public_code} and archived it. No money was added and no refund was sent.`,
      order: staffOrderView(after) });
  }
  if (action === "staff-archive" || action === "staff-unarchive") {
    // Mike Dec 22 2026: paid/deposited gifts may archive too.
    // Hide only — money, note and text do not change. A gift that
    // still needs staff action stays visible (auto-unarchive):
    // payment check, stuck/needs-staff, refund, text or note failed.
    // Later action transitions (claim/payment/fulfilment/refund)
    // clear archived_at, so action needed brings it back by itself.
    const archiving = action === "staff-archive";
    const actionNeeded = (o: any) =>
      ["manual_pending", "needs_staff", "refund_flagged", "paid", "fulfilling"].includes(o.status) ||
      (o.status === "fulfilled" && ["manual_pending", "failed"].includes(o.text_status)) ||
      o.note_status === "failed";
    if (archiving && order.archived_at)
      return json(req, { ok: true, message: "Already archived.", order: staffOrderView(order) });
    if (!archiving && !order.archived_at)
      return json(req, { ok: true, message: "Not archived.", order: staffOrderView(order) });
    const nowIso = new Date().toISOString();
    // Multi-gift checkout: archive/unarchive every gift bought
    // together (same archived_at stamp), never just one of them.
    let siblings: any[] = [order];
    if (order.checkout_id) {
      const { data: sibs } = await db.from("gift_money_orders").select("*")
        .eq("checkout_id", order.checkout_id);
      siblings = sibs?.length ? sibs : [order];
    }
    if (archiving && siblings.some(actionNeeded))
      return fail(req,
        "This gift still needs staff action, so it stays on the list. Finish the payment check / text / retry first, then archive.", 409);
    let q = db.from("gift_money_orders").update({
      archived_at: archiving ? nowIso : null,
      archived_by: archiving ? staff.name : null,
      updated_at: nowIso,
    });
    q = order.checkout_id
      ? q.eq("checkout_id", order.checkout_id)
      : q.eq("id", id);
    // Conditional: if payment lands mid-tap, the update matches
    // nothing instead of hiding a paid gift.
    q = archiving
      ? q.is("archived_at", null)
      : q.not("archived_at", "is", null);
    if (!archiving && order.checkout_id)
      q = q.eq("archived_at", order.archived_at);
    const { data: rows, error } = await q.select("*");
    if (error) { logDbError(action, error); return fail(req, GENERIC, 500); }
    const after = (rows ?? []).find((r: any) => r.id === id) ?? null;
    if (!after)
      return fail(req, archiving
        ? "This gift just changed (maybe payment arrived). Refresh and check before archiving."
        : "This gift just changed. Refresh and try again.", 409);
    await audit(archiving ? "gift-archived" : "gift-unarchived",
      `gift:${order.public_code}`,
      { by: staff.name, status: order.status, gifts: (rows ?? []).length });
    return json(req, { ok: true,
      message: archiving
        ? ((rows ?? []).length > 1
            ? `Archived ${(rows ?? []).length} gifts bought together. Hidden unless Show archived is on. Money, notes and texts did not change.`
            : "Archived. It is hidden unless Show archived is on. Money, note and text did not change.")
        : "Moved back to the list.",
      order: staffOrderView(after) });
  }
  if (action === "staff-confirm-manual") {
    if (order.checkout_id) {
      // Multi-gift: one Venmo/Zelle total — confirm releases ALL gifts.
      const { data: checkout } = await db.from("gift_checkouts").select("*")
        .eq("id", order.checkout_id).maybeSingle();
      if (!checkout || checkout.status !== "manual_pending")
        return fail(req, `Nothing to confirm — checkout status is ${checkout?.status ?? "missing"}.`);
      await audit("gift-multi-confirmed", `gift:${checkout.public_code}`,
        { by: staff.name, method: checkout.payment_method });
      await completeMultiCheckout(checkout, "", staff.name);
      const { data: after } = await db.from("gift_money_orders").select("*")
        .eq("id", id).maybeSingle();
      return json(req, { ok: true, order: after ? staffOrderView(after) : null,
        message: `Payment confirmed — all gifts in ${checkout.public_code} released. ` +
          "Any gift that needs help shows its error on the staff list." });
    }
    if (order.status !== "manual_pending" || !MANUAL_METHODS.includes(order.payment_method))
      return fail(req, `Nothing to confirm — status is ${order.status}.`);
    // Atomic claim: only one staff tap can move pending -> paid,
    // then the normal exactly-once fulfilment adds the money.
    const { data: claimed } = await db.from("gift_money_orders").update({
      status: "paid", paid_at: new Date().toISOString(),
      manual_confirmed_at: new Date().toISOString(), manual_confirmed_by: staff.name,
      error: null, updated_at: new Date().toISOString(),
    }).eq("id", id).eq("status", "manual_pending").select("*").maybeSingle();
    if (!claimed) return fail(req, "Already confirmed by someone else.", 409);
    await audit("gift-manual-confirmed", `gift:${order.public_code}`,
      { by: staff.name, method: order.payment_method });
    await fulfilOrder(id);
    const { data: after } = await db.from("gift_money_orders").select("*").eq("id", id).maybeSingle();
    return json(req, { ok: true, order: after ? staffOrderView(after) : null,
      message: after?.status === "fulfilled" ? "Done — money is in the account."
        : "Payment confirmed, but adding money needs help. See the error on the gift." });
  }
  if (action === "staff-manual-not-seen") {
    if (order.checkout_id) {
      const { data: checkout } = await db.from("gift_checkouts").select("*")
        .eq("id", order.checkout_id).maybeSingle();
      if (!checkout || checkout.status !== "manual_pending")
        return fail(req, `Nothing pending — checkout status is ${checkout?.status ?? "missing"}.`);
      await db.from("gift_checkouts").update({
        manual_last_checked_at: new Date().toISOString(),
        manual_last_checked_by: staff.name,
        updated_at: new Date().toISOString(),
      }).eq("id", checkout.id);
      await db.from("gift_money_orders").update({
        manual_last_checked_at: new Date().toISOString(),
        manual_last_checked_by: staff.name,
        error: `${methodLabel(checkout.payment_method)} payment not seen yet — checked by ${staff.name}. Do not add money until it shows.`,
        updated_at: new Date().toISOString(),
      }).eq("checkout_id", checkout.id).eq("status", "manual_pending");
      await emailPaymentNotSeen({ to: checkout.buyer_email,
        code: checkout.public_code, method: checkout.payment_method,
        paymentCents: checkout.payment_amount_cents ?? checkout.total_cents,
        checkedAt: new Date().toISOString(), group: false });
      const { data: after } = await db.from("gift_money_orders").select("*")
        .eq("id", id).maybeSingle();
      return json(req, { ok: true, order: after ? staffOrderView(after) : null,
        message: "Marked not seen yet. Whole checkout stays pending — no money added." });
    }
    if (order.status !== "manual_pending")
      return fail(req, `Nothing pending — status is ${order.status}.`);
    const { data: after, error } = await db.from("gift_money_orders").update({
      manual_last_checked_at: new Date().toISOString(), manual_last_checked_by: staff.name,
      error: `${methodLabel(order.payment_method)} payment not seen yet — checked by ${staff.name}. Do not add money until it shows.`,
      updated_at: new Date().toISOString(),
    }).eq("id", id).eq("status", "manual_pending").select("*").maybeSingle();
    if (error || !after) { logDbError(action, error); return fail(req, GENERIC, 500); }
    await audit("gift-manual-not-seen", `gift:${order.public_code}`,
      { by: staff.name, method: order.payment_method });
    await emailPaymentNotSeen({ to: after.buyer_email, code: after.public_code,
      method: after.payment_method,
      paymentCents: after.payment_amount_cents ?? after.amount_cents,
      checkedAt: after.manual_last_checked_at, group: false });
    return json(req, { ok: true, order: staffOrderView(after),
      message: "Marked not seen yet. It stays pending — no money added." });
  }
  if (action === "staff-retry") {
    if (!["paid", "needs_staff"].includes(order.status))
      return fail(req, `Nothing to retry — status is ${order.status}.`);
    await audit("gift-retry", `gift:${order.public_code}`, { by: staff.name });
    await fulfilOrder(id);
    const { data: after } = await db.from("gift_money_orders").select("*").eq("id", id).maybeSingle();
    return json(req, { ok: true, order: after ? staffOrderView(after) : null,
      message: after?.status === "fulfilled" ? "Done — money is in the account."
        : "Still needs help. See the error on the gift." });
  }
  return fail(req, GENERIC, 400);
}

// ---------- return >21 days alert (Mike Dec 22 2026) ----------
// Lightspeed R-Series has no sale webhooks and no built-in return
// age block, so pg_cron polls this action every 5 minutes (store
// hours, blackout-gated). A return = completed, non-voided sale
// with a negative-quantity SaleLine (per line, so exchanges whose
// total nets positive still count). Each refund line's
// parentSaleLineID -> original SaleLine -> original Sale
// completeTime gives the exact age. Alert (email Mike + orders1)
// when age > 21 calendar days (America/New_York), or when a return
// line has NO original sale linked (manual return — age cannot be
// checked, and it is the loophole around the 21-day policy).
// Internal gift/birth funding sales carry payments only, no
// negative SaleLines, so they never alert. Dedupe: return_alerts
// PK sale_id, row claimed before email, deleted if email fails so
// the next poll retries. Same cron secret + shared Lightspeed
// token (ls()) as daily-summary — no second token refresher.
//
// BOUNDED CHUNKS (Dec 22 late): one invocation never scans the
// whole window. Hard caps per call: pages of sales, return sales
// processed, Lightspeed calls, and a wall-clock budget well under
// the 60s pg_net cron timeout — so a 90-day dry run or a post-
// blackout backlog can never time out mid-scan. Lookups are
// batched: the sales page loads SaleLines + SaleLines.Item +
// Customer relations inline, parent SaleLines and original Sales
// and Employees are fetched with ONE IN,[...] query each per page
// (max 100 ids/field), and dedupe is one .in() query per page —
// no per-line/per-sale lookups. Progress is a cursor
// {since, scanStart, path, doneIds}: dry runs return nextCursor
// for the caller to pass back until done=true; live polls persist
// the cursor in return_alert_state.poll_cursor and the next 5-min
// poll resumes exactly there. The watermark advances ONLY when a
// scan completes (to scanStart, so sales updated mid-scan are
// caught by the next scan's 15-min overlap + dedupe) — a partial
// chunk, email failure, or exhausted 429 never skips a return.
// Starts DISABLED (enabled=false): deploy, loop the dry run with
// nextCursor, Mike eyeballs would-alert list, then
// {action:"return-alert-enable"} sets enabled + watermark=now so
// only future returns alert.
// RETURN_ALERT_PURE_START
const returnNyDay = (d: Date) => new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
}).format(d);
const returnAgeDays = (original: Date, returned: Date) =>
  Math.round((Date.parse(returnNyDay(returned) + "T12:00:00Z") -
    Date.parse(returnNyDay(original) + "T12:00:00Z")) / 86400_000);
const returnNegLines = (sale: any) =>
  asArray(sale?.SaleLines?.SaleLine).filter((l: any) =>
    Number(l.unitQuantity) < 0 && !isTrue(l.archived));
const returnLineCents = (l: any) => Math.round(Math.abs(
  Number(l.calcTotal ?? l.calcSubtotal ??
    (Number(l.unitPrice) || 0) * (Number(l.unitQuantity) || 0))) * 100);
const returnBackoffMs = (attempt: number) =>
  Math.min(30_000, 2_000 * 2 ** attempt);
// Live payloads carry updateTime; docs spell it updatetime. Read both.
const returnUpdateMs = (sale: any) => new Date(
  sale?.updateTime ?? sale?.updatetime ?? sale?.timeStamp ??
  sale?.completeTime).getTime() || 0;
// Per-invocation caps. Caller may only shrink them (chunk:{...});
// defaults: 3 pages (300 sales), 25 returns, 30 LS calls, 40s.
const returnChunkLimits = (c: any) => {
  const clamp = (v: any, def: number, lo: number, hi: number) =>
    Math.min(hi, Math.max(lo, Math.floor(Number(v)) || def));
  return {
    pages: clamp(c?.pages, 3, 1, 5),
    returns: clamp(c?.returns, 25, 1, 50),
    lsCalls: clamp(c?.lsCalls, 30, 5, 40),
    budgetMs: clamp(c?.budgetMs, 40_000, 5_000, 45_000),
  };
};
// One IN query for up to 100 ids (Lightspeed max per field).
const returnInPath = (kind: string, field: string, ids: any[]) =>
  `${kind}.json?limit=100&${field}=` +
  encodeURIComponent(`IN,[${ids.join(",")}]`);
const returnUniqIds = (vals: any[]) => [...new Set(vals
  .map((v) => String(v ?? "")).filter((v) => v && v !== "0"))];
// Cursor is opaque to callers; only our own Sale.json page paths
// are accepted back, so a tampered cursor cannot aim ls() elsewhere.
const returnCursorEncode = (cur: any) =>
  btoa(JSON.stringify(cur)).replace(/\+/g, "-").replace(/\//g, "_")
    .replace(/=+$/, "");
const returnCursorDecode = (s: any) => {
  try {
    if (typeof s !== "string" || !s || s.length > 20_000) return null;
    const cur = JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/")));
    if (!cur || cur.v !== 1 || typeof cur.since !== "string" ||
      typeof cur.scanStart !== "string" ||
      !(cur.path === null || (typeof cur.path === "string" &&
        cur.path.startsWith("Sale.json?"))) ||
      !Array.isArray(cur.doneIds)) return null;
    cur.doneIds = cur.doneIds.map(String).slice(0, 200);
    return cur;
  } catch { return null; }
};

// Report-email accumulation (Mike Dec 22 2026): the 60-day report
// recomputes from a chunked dry run; alerts ride back to the caller
// in an opaque report token between chunks and are sanitized +
// deduped by saleId on every hop, so a tampered token can only
// garble Mike's own report, never aim it elsewhere (recipient is
// hardcoded in returnAlertReportEmail, cron secret required).
const returnReportStr = (v: any, max: number) =>
  String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);
const returnReportAlert = (a: any) => ({
  saleId: returnReportStr(a?.saleId, 40),
  kind: a?.kind === "manual-no-original" ? "manual-no-original" : "over-21-days",
  maxAgeDays: Number.isFinite(Number(a?.maxAgeDays)) && a?.maxAgeDays !== null
    ? Math.max(0, Math.floor(Number(a.maxAgeDays))) : null,
  manual: a?.manual === true,
  returnTicket: returnReportStr(a?.returnTicket, 40),
  returnDate: returnReportStr(a?.returnDate, 10),
  refundCents: Math.max(0, Math.floor(Number(a?.refundCents) || 0)),
  employee: returnReportStr(a?.employee, 120),
  customer: returnReportStr(a?.customer, 120),
  lines: (Array.isArray(a?.lines) ? a.lines : []).slice(0, 20).map((l: any) => ({
    item: returnReportStr(l?.item, 160) || "Item",
    qty: Math.max(0, Number(l?.qty) || 0),
    refundCents: Math.max(0, Math.floor(Number(l?.refundCents) || 0)),
    ageDays: Number.isFinite(Number(l?.ageDays)) && l?.ageDays !== null
      ? Math.max(0, Math.floor(Number(l.ageDays))) : null,
    originalTicket: returnReportStr(l?.originalTicket, 40),
    originalDate: returnReportStr(l?.originalDate, 10),
  })),
});
const returnReportMerge = (prior: any[], fresh: any[]) => {
  const byId = new Map();
  for (const a of [...(prior ?? []), ...(fresh ?? [])]) {
    const cleanA = returnReportAlert(a);
    if (cleanA.saleId && !byId.has(cleanA.saleId)) byId.set(cleanA.saleId, cleanA);
  }
  return [...byId.values()].slice(0, 200)
    .sort((x, y) => x.returnDate.localeCompare(y.returnDate) ||
      x.saleId.localeCompare(y.saleId));
};
const returnReportEncode = (state: any) => {
  const bytes = new TextEncoder().encode(JSON.stringify({
    v: 1, alerts: returnReportMerge(state?.alerts ?? [], []),
    scanned: Math.max(0, Math.floor(Number(state?.scanned) || 0)),
    returns: Math.max(0, Math.floor(Number(state?.returns) || 0)),
  }));
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192)
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const returnReportDecode = (t: any) => {
  try {
    if (typeof t !== "string" || !t || t.length > 1_000_000) return null;
    const bin = atob(t.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const state = JSON.parse(new TextDecoder().decode(bytes));
    if (!state || state.v !== 1 || !Array.isArray(state.alerts)) return null;
    return { alerts: returnReportMerge(state.alerts, []),
      scanned: Math.max(0, Math.floor(Number(state.scanned) || 0)),
      returns: Math.max(0, Math.floor(Number(state.returns) || 0)) };
  } catch { return null; }
};
const returnReportMoney = (cents: number) =>
  `$${(cents / 100).toFixed(2)}`;
const returnReportLine = (a: any) => {
  const age = a.kind === "manual-no-original"
    ? "manual, no original linked"
    : `${a.maxAgeDays} days old`;
  const items = a.lines.map((l: any) =>
    `${l.item} x${l.qty} (${returnReportMoney(l.refundCents)}` +
    (l.ageDays !== null ? `, bought ${l.originalDate}` : ", no original") + ")")
    .join("; ");
  return `${a.returnDate} | ${a.customer || "Not attached"} | ` +
    `${returnReportMoney(a.refundCents)} | ${age} | ` +
    `employee ${a.employee || "Unknown"} | ${items}`;
};
// RETURN_ALERT_PURE_END
const RETURN_ALERT_EMAILS = ["orders1@mystrollers.com"];
// All return-alert Lightspeed calls go through returnLs: strictly
// sequential (promise queue, even across overlapping polls in one
// isolate), throttled to >=1.1s between starts (Lightspeed leaky
// bucket refills ~1/sec), and 429s retry with exponential backoff
// (2s/4s/8s/16s, honoring Retry-After up to 60s) instead of
// failing the poll or masquerading as a manual return. A chunk
// deadline caps every wait: if throttle/backoff would cross it,
// throw {budgetExceeded:true} and the caller ends the chunk with
// a resumable cursor instead of running into the cron timeout.
const returnSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let returnLsQueue: Promise<unknown> = Promise.resolve();
let returnLsLastStart = 0;
async function returnLs(path: string, stage: string, deadline = 0): Promise<any> {
  const run = async () => {
    for (let attempt = 0; ; attempt++) {
      const wait = returnLsLastStart + 1_100 - Date.now();
      if (wait > 0) {
        if (deadline && Date.now() + wait > deadline)
          throw Object.assign(new Error("return-alert chunk budget"), { budgetExceeded: true });
        await returnSleep(wait);
      }
      returnLsLastStart = Date.now();
      try { return await ls(path, {}, stage); }
      catch (e) {
        if ((e as any)?.status !== 429 || attempt >= 4) throw e;
        const retryAfter = Number((e as any)?.retryAfterMs) || 0;
        const backoff = Math.min(60_000,
          Math.max(returnBackoffMs(attempt), retryAfter));
        if (deadline && Date.now() + backoff > deadline)
          throw Object.assign(new Error("return-alert chunk budget"), { budgetExceeded: true });
        console.error("gift-money return-alert 429 backoff attempt", attempt + 1);
        await returnSleep(backoff);
      }
    }
  };
  const result = returnLsQueue.then(run, run);
  returnLsQueue = result.catch(() => {});
  return result;
}
async function returnAlertCheck(req: Request, b: any) {
  const given = req.headers.get("x-gift-cron-secret") ?? "";
  if (!DAILY_SUMMARY_SECRET || !timingSafeEq(given, DAILY_SUMMARY_SECRET))
    return fail(req, GENERIC, 403);
  const now = new Date();
  const dryRun = b?.dryRun === true;
  const { data: state, error: stateErr } = await db.from("return_alert_state")
    .select("*").eq("id", 1).maybeSingle();
  if (stateErr || !state) {
    console.error("gift-money return-alert state missing", stateErr?.message ?? "");
    return fail(req, GENERIC, 500);
  }
  if (!dryRun) {
    if (!state.enabled)
      return json(req, { ok: true, skipped: "return alert not enabled yet (dry run first)" });
    let blackout = true; // fail closed, cursor/watermark hold for after havdalah
    try { blackout = await dailySummaryBlackout(now); }
    catch (e) { console.error("gift-money return-alert blackout check failed", String(e).slice(0, 160)); }
    if (blackout) return json(req, { ok: true, skipped: "Shabbat/holiday blackout" });
    const { hour } = nyClock(now);
    if (b?.forceTime !== true && (hour < 8 || hour >= 22))
      return json(req, { ok: true, skipped: "outside store hours" });
  }
  const limits = returnChunkLimits(b?.chunk);
  const deadline = Date.now() + limits.budgetMs;
  let lsCalls = 0;
  const countedLs = async (path: string, stage: string) => {
    if (lsCalls >= limits.lsCalls || Date.now() > deadline)
      throw Object.assign(new Error("return-alert chunk budget"), { budgetExceeded: true });
    lsCalls++;
    return await returnLs(path, stage, deadline);
  };
  // Resume: dry cursor from caller, live cursor persisted in state.
  const resumed = returnCursorDecode(dryRun ? b?.cursor : state.poll_cursor);
  const daysBack = Math.min(180, Math.max(1, Number(b?.daysBack) || 90));
  const since = resumed ? new Date(resumed.since) : dryRun
    ? new Date(now.getTime() - daysBack * 86400_000)
    : new Date(new Date(state.watermark).getTime() - 15 * 60_000);
  const scanStart = resumed?.scanStart ?? now.toISOString();
  let path: string | null = resumed ? resumed.path
    : `Sale.json?completed=true&voided=false&limit=100` +
      `&updateTime=${encodeURIComponent(">," + since.toISOString())}` +
      `&load_relations=${encodeURIComponent('["SaleLines","SaleLines.Item","Customer"]')}`;
  let doneIds: string[] = resumed ? [...resumed.doneIds] : [];
  const alerts: any[] = [];
  let scanned = 0, returnsSeen = 0, emailed = 0, alreadyAlerted = 0,
    pages = 0, returnsDone = 0, partial = "";
  // Batched IN lookup; a non-429 failure reads as "not found"
  // (manual-return alert) exactly like the old per-id lookup, an
  // exhausted 429 / budget stop ends the chunk resumably.
  const batchById = async (kind: string, field: string, ids: string[]) => {
    const map = new Map<string, any>();
    for (let i = 0; i < ids.length; i += 100) {
      const part = ids.slice(i, i + 100);
      const d = await countedLs(returnInPath(kind, field, part),
        "return-alert-lookup")
        .catch((e) => {
          if ((e as any)?.status === 429 || (e as any)?.budgetExceeded) throw e;
          console.error("gift-money return-alert batch lookup failed", kind,
            String(e).slice(0, 160));
          return null;
        });
      for (const rec of asArray(d?.[kind]))
        map.set(String(rec[field]), rec);
    }
    return map;
  };
  try {
    while (path && pages < limits.pages && returnsDone < limits.returns) {
      if (Date.now() > deadline) { partial = "budget"; break; }
      const pagePath: string = path;
      const d = await countedLs(pagePath, "return-alert-sales");
      pages++;
      const pageSales = asArray(d.Sale)
        .filter((s: any) => !doneIds.includes(String(s.saleID)));
      const next = d?.["@attributes"]?.next;
      let nextPath: string | null = null;
      if (typeof next === "string" && next) {
        const m = next.match(/\/Account\/\d+\/(.+)$/);
        if (m) nextPath = m[1];
      }
      // This page's returns, capped by the chunk return budget.
      const pageReturns = pageSales.filter((s: any) =>
        returnNegLines(s).length && isTrue(s.completed) && !isTrue(s.voided) &&
        (!dryRun || new Date(s.completeTime).getTime() >= since.getTime()));
      const take = pageReturns.slice(0, limits.returns - returnsDone);
      const takeIds = new Set(take.map((s: any) => String(s.saleID)));
      // One dedupe query for the page (live only).
      const priorIds = new Set<string>();
      if (!dryRun && take.length) {
        const { data: prior } = await db.from("return_alerts")
          .select("sale_id").in("sale_id", [...takeIds]);
        for (const r of prior ?? []) priorIds.add(String(r.sale_id));
      }
      const fresh = take.filter((s: any) => !priorIds.has(String(s.saleID)));
      alreadyAlerted += take.length - fresh.length;
      // Batched relations for the whole page: parent lines, then
      // original sales, then employees. Items + customers already
      // rode in on the sales page relations.
      const parentIds = returnUniqIds(fresh.flatMap((s: any) =>
        returnNegLines(s).map((l: any) => l.parentSaleLineID)));
      const parentLines = parentIds.length
        ? await batchById("SaleLine", "saleLineID", parentIds) : new Map();
      const origIds = returnUniqIds([...parentLines.values()]
        .map((pl: any) => pl.saleID));
      const origSales = origIds.length
        ? await batchById("Sale", "saleID", origIds) : new Map();
      const empIds = returnUniqIds(fresh.map((s: any) => s.employeeID));
      const employees = empIds.length
        ? await batchById("Employee", "employeeID", empIds) : new Map();
      const person = (p: any) => clean(
        [p?.firstName, p?.lastName].filter(Boolean).join(" ") || p?.company, 120);
      let stoppedMidPage = false;
      for (const sale of take) {
        const saleId = String(sale.saleID);
        if (priorIds.has(saleId)) { doneIds.push(saleId); returnsDone++; continue; }
        if (Date.now() > deadline) { partial = "budget"; stoppedMidPage = true; break; }
        returnsSeen++;
        const returnedAt = new Date(sale.completeTime);
        const lines: any[] = [];
        let maxAge = -1, manual = false;
        for (const l of returnNegLines(sale)) {
          const parentId = String(l.parentSaleLineID ?? "0");
          let original: any = null, age: number | null = null;
          const pl = parentId !== "0" ? parentLines.get(parentId) : null;
          const os = pl ? origSales.get(String(pl.saleID)) : null;
          if (os?.completeTime) {
            original = os;
            age = returnAgeDays(new Date(original.completeTime), returnedAt);
          }
          if (age === null) manual = true; else maxAge = Math.max(maxAge, age);
          lines.push({
            item: clean(l.Item?.description, 160) ||
              (l.itemID && String(l.itemID) !== "0" ? `Item ${l.itemID}` : "Item"),
            qty: Math.abs(Number(l.unitQuantity) || 0),
            refundCents: returnLineCents(l), ageDays: age,
            originalTicket: original ? clean(original.ticketNumber, 40) : "",
            originalDate: original ? returnNyDay(new Date(original.completeTime)) : "",
          });
        }
        doneIds.push(saleId); returnsDone++;
        if (!manual && maxAge <= 21) continue;
        const alert = {
          saleId, kind: manual && maxAge <= 21 ? "manual-no-original" : "over-21-days",
          maxAgeDays: maxAge >= 0 ? maxAge : null, manual,
          returnTicket: clean(sale.ticketNumber, 40),
          returnDate: returnNyDay(returnedAt),
          refundCents: lines.reduce((t, x) => t + x.refundCents, 0),
          employee: person(employees.get(String(sale.employeeID))),
          customer: person(sale.Customer),
          lines,
        };
        alerts.push(alert);
        if (dryRun) continue;
        // Claim dedupe row first; delete it if the email fails (retry).
        const { error: claimErr } = await db.from("return_alerts").insert({
          sale_id: saleId, kind: alert.kind, detail: alert,
        });
        if (claimErr) { alreadyAlerted++; continue; }
        const headline = alert.kind === "manual-no-original"
          ? "Return with no original sale linked"
          : `Return after ${alert.maxAgeDays} days (over 21-day policy)`;
        const rows: [string, string][] = [
          ["Return ticket", alert.returnTicket || saleId],
          ["Return date", alert.returnDate],
          ["Refund amount", money(alert.refundCents)],
          ...(alert.maxAgeDays !== null ? [["Original sale age", `${alert.maxAgeDays} days`] as [string, string]] : []),
          ...(alert.manual ? [["Warning", "At least one returned item has no original sale linked — age cannot be checked"] as [string, string]] : []),
          ["Employee", alert.employee || "Unknown"],
          ["Customer", alert.customer || "Not attached"],
          ...lines.map((x, i) => [`Item ${i + 1}`,
            `${x.item} x${x.qty} — ${money(x.refundCents)}` +
            (x.ageDays !== null ? `, bought ${x.originalDate} (ticket ${x.originalTicket}), ${x.ageDays} days old`
              : ", no original sale linked")] as [string, string]),
        ];
        const sent = await sendResend({ from: GIFT_EMAIL_FROM, to: RETURN_ALERT_EMAILS,
          subject: `Baby Central return alert: ${headline} — ${money(alert.refundCents)}`,
          text: `${headline}\n` + rows.map(([k, v]) => `${k}: ${v}`).join("\n"),
          html: `<h2>${escHtml(headline)}</h2><table>` +
            rows.map(([k, v]) => `<tr><td><b>${escHtml(k)}</b></td><td>${escHtml(v)}</td></tr>`).join("") +
            `</table>` });
        if (!sent) {
          await db.from("return_alerts").delete().eq("sale_id", saleId);
          console.error("gift-money return-alert email failed sale", saleId);
          // Un-mark this sale: watermark not advanced, cursor stays
          // on it, next poll retries the email before moving on.
          doneIds = doneIds.filter((id) => id !== saleId);
          partial = "email-failed";
          stoppedMidPage = true;
          break;
        }
        await db.from("return_alerts").update({ emailed_at: new Date().toISOString() })
          .eq("sale_id", saleId);
        emailed++;
      }
      scanned += pageSales.filter((s: any) =>
        !returnNegLines(s).length || takeIds.has(String(s.saleID)) &&
        doneIds.includes(String(s.saleID))).length;
      const pageFullyDone = !stoppedMidPage && take.length === pageReturns.length;
      if (pageFullyDone) {
        path = nextPath; doneIds = [];
      } else {
        // Resume re-fetches this page, skipping doneIds.
        path = pagePath;
        if (!partial) partial = "chunk-limit";
        break;
      }
    }
  } catch (e) {
    if ((e as any)?.budgetExceeded) partial = "budget";
    else if ((e as any)?.status === 429) partial = "rate-limited";
    else throw e;
  }
  if (path && !partial) partial = "chunk-limit";
  const done = !path && !partial;
  const nextCursor = done ? null : returnCursorEncode({
    v: 1, since: since.toISOString(), scanStart, path, doneIds,
  });
  if (!dryRun) {
    const patch: any = { last_poll_at: now.toISOString(), poll_cursor: nextCursor };
    if (done) patch.watermark = scanStart; // only a completed scan advances it
    const { error: updErr } = await db.from("return_alert_state")
      .update(patch).eq("id", 1);
    if (updErr) console.error("gift-money return-alert state update failed",
      updErr.message);
  }
  return json(req, { ok: true, dryRun, done, partial: partial || null,
    nextCursor, scanned, returns: returnsSeen, wouldAlert: alerts.length,
    emailed, alreadyAlerted, pages, lsCalls, limits,
    alerts: alerts.slice(0, 50) });
}
async function returnAlertEnable(req: Request) {
  const given = req.headers.get("x-gift-cron-secret") ?? "";
  if (!DAILY_SUMMARY_SECRET || !timingSafeEq(given, DAILY_SUMMARY_SECRET))
    return fail(req, GENERIC, 403);
  const { error } = await db.from("return_alert_state").update({
    enabled: true, watermark: new Date().toISOString(), poll_cursor: null,
  }).eq("id", 1);
  if (error) return fail(req, GENERIC, 500);
  return json(req, { ok: true, enabled: true,
    note: "Only returns from now on will alert." });
}

// Last-60-days report email (Mike Dec 22 2026: "Whats the users for
// each, Send me an email"). Cron secret only, recipient hardcoded to
// Mike only — any to/cc in the body is ignored. Recomputes fresh
// from a chunked dry run (daysBack fixed at 60, no dedupe rows, no
// watermark/cursor state touched, live alert untouched): caller
// loops {action:"return-alert-report-email"} passing back
// nextCursor + report token until done=true; the final chunk sends
// ONE email listing every over-21-day / manual return with date,
// customer, amount, age, employee, and items. Blackout fail-closed:
// no chunk runs and no email sends on Shabbat/holiday.
async function returnAlertReportEmail(req: Request, b: any) {
  const given = req.headers.get("x-gift-cron-secret") ?? "";
  if (!DAILY_SUMMARY_SECRET || !timingSafeEq(given, DAILY_SUMMARY_SECRET))
    return fail(req, GENERIC, 403);
  let blackout = true;
  try { blackout = await dailySummaryBlackout(new Date()); }
  catch (e) { console.error("gift-money return-report blackout check failed", String(e).slice(0, 160)); }
  if (blackout) return json(req, { ok: true, done: false,
    skipped: "Shabbat/holiday blackout", emailed: false });
  const prior = b?.report ? returnReportDecode(b.report) : null;
  if (b?.report && !prior) return fail(req, GENERIC, 400);
  const chunkRes = await returnAlertCheck(req,
    { dryRun: true, daysBack: 60, cursor: b?.cursor, chunk: b?.chunk });
  const data: any = await chunkRes.json().catch(() => null);
  if (!data?.ok) return json(req, data ?? { error: GENERIC }, chunkRes.status);
  const alerts = returnReportMerge(prior?.alerts ?? [], data.alerts ?? []);
  const scanned = (prior?.scanned ?? 0) + (Number(data.scanned) || 0);
  const returns = (prior?.returns ?? 0) + (Number(data.returns) || 0);
  if (!data.done) return json(req, { ok: true, done: false,
    partial: data.partial ?? null, nextCursor: data.nextCursor,
    report: returnReportEncode({ alerts, scanned, returns }),
    scanned, returns, wouldAlert: alerts.length, emailed: false });
  const totalCents = alerts.reduce((t: number, a: any) => t + a.refundCents, 0);
  const over21 = alerts.filter((a: any) => a.kind === "over-21-days");
  const manual = alerts.filter((a: any) => a.kind === "manual-no-original");
  const headline = `Returns over 21 days — last 60 days: ${alerts.length} returns, ${money(totalCents)}`;
  const summary = `${over21.length} over the 21-day policy` +
    (manual.length ? `, ${manual.length} manual with no original sale linked` : "") +
    `. Scanned ${scanned} sales, ${returns} returns total.`;
  const text = `${headline}\n${summary}\n\n` +
    (alerts.length ? alerts.map(returnReportLine).join("\n")
      : "No returns over 21 days in the last 60 days.");
  const html = `<h2>${escHtml(headline)}</h2><p>${escHtml(summary)}</p>` +
    (alerts.length
      ? `<table><tr><th>Return date</th><th>Customer</th><th>Refund</th>` +
        `<th>Age</th><th>Employee</th><th>Items</th></tr>` +
        alerts.map((a: any) => `<tr><td>${escHtml(a.returnDate)}</td>` +
          `<td>${escHtml(a.customer || "Not attached")}</td>` +
          `<td>${escHtml(money(a.refundCents))}</td>` +
          `<td>${escHtml(a.kind === "manual-no-original"
            ? "manual, no original linked" : `${a.maxAgeDays} days`)}</td>` +
          `<td>${escHtml(a.employee || "Unknown")}</td>` +
          `<td>${escHtml(a.lines.map((l: any) =>
            `${l.item} x${l.qty} (${money(l.refundCents)}` +
            (l.ageDays !== null ? `, bought ${l.originalDate}` : ", no original") +
            ")").join("; "))}</td></tr>`).join("") + `</table>`
      : `<p>No returns over 21 days in the last 60 days.</p>`);
  const sent = await sendResend({ from: GIFT_EMAIL_FROM,
    to: ["orders1@mystrollers.com"],
    subject: `Baby Central ${headline}`, text, html });
  if (!sent) console.error("gift-money return-report email failed");
  return json(req, { ok: sent, done: true, emailed: sent,
    to: "orders1@mystrollers.com", daysBack: 60, scanned, returns,
    wouldAlert: alerts.length, over21: over21.length,
    manual: manual.length, totalCents,
    alerts: alerts.slice(0, 50) }, sent ? 200 : 502);
}

// ---------- daily 6:30 PM collected-total email (Mike Dec 20 2026) ----------
// pg_cron fires at BOTH 22:30 and 23:30 UTC (sql/daily-summary-cron.sql);
// only the run that is 6:30 PM in New York sends, so DST is handled.
// Counts money actually COLLECTED today (NY date): single gifts by
// paid_at (card webhook / staff-confirmed Venmo-Zelle) plus group
// chip-ins by paid_at. The group completion order (payment_method
// "group") is excluded so chip-ins are never double-counted. Pending
// Venmo/Zelle (not yet seen by staff) and refund-flagged money are
// reported separately, never in the collected total. Archived gifts
// still count: archiving does not change money. Shabbat/Yom Tov
// blackout: no email from candle-lighting to havdalah (fail closed).
const DAILY_SUMMARY_SECRET = env("GIFT_DAILY_SUMMARY_SECRET");
const nyDateKey = (d: Date) => new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
}).format(d);
const nyClock = (d: Date) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { hour: Number(p.hour) % 24, minute: Number(p.minute) };
};
async function dailySummaryBlackout(now: Date): Promise<boolean> {
  const day = 86400_000;
  const iso = (d: Date) => nyDateKey(d);
  const urls = [
    "https://www.hebcal.com/shabbat?cfg=json&latitude=40.59&longitude=-73.97&tzid=America/New_York",
    `https://www.hebcal.com/hebcal?cfg=json&v=1&i=off&maj=on&c=on&latitude=40.59&longitude=-73.97&tzid=America/New_York&start=${iso(new Date(now.getTime() - 3 * day))}&end=${iso(new Date(now.getTime() + 3 * day))}`,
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
  if (!candles.length || !havdalahs.length) throw new Error("hebcal no candle/havdalah items");
  return candles.some((c) => c <= now.getTime() &&
    havdalahs.some((h) => h > c && h - c < 4 * day && now.getTime() < h));
}
async function dailySummary(req: Request, b: any) {
  const given = req.headers.get("x-gift-cron-secret") ?? "";
  if (!DAILY_SUMMARY_SECRET || !timingSafeEq(given, DAILY_SUMMARY_SECRET))
    return fail(req, GENERIC, 403);
  const now = new Date();
  const today = nyDateKey(now);
  const dryRun = b?.dryRun === true;
  const correctedRerun = b?.correctedRerun === true;
  if (!dryRun && !correctedRerun && b?.forceTime !== true) {
    const { hour, minute } = nyClock(now);
    if (hour !== 18 || minute < 25 || minute > 59)
      return json(req, { ok: true, skipped: "not 6:30 PM New York", date: today });
  }
  if (!dryRun) {
    let blackout = true; // fail closed if hebcal cannot be checked
    try { blackout = await dailySummaryBlackout(now); }
    catch (e) { console.error("gift-money daily-summary blackout check failed", String(e).slice(0, 160)); }
    if (blackout) return json(req, { ok: true, skipped: "Shabbat/holiday blackout", date: today });
    const auditKey = correctedRerun ? `gift-daily-summary-corrected:${today}` : `gift-daily-summary:${today}`;
    const { data: prior } = await db.from("kiosk_audit").select("id")
      .eq("event", "gift-daily-summary").eq("rate_key", auditKey).limit(1);
    if (prior?.length) return json(req, { ok: true, skipped: correctedRerun ? "corrected rerun already sent today" : "already sent today", date: today });
  }
  const since = new Date(now.getTime() - 48 * 3600_000).toISOString();
  const [ordersRes, contribsRes] = await Promise.all([
    db.from("gift_money_orders")
      .select("id,public_code,checkout_id,amount_cents,payment_amount_cents,fee_cents,payment_method,status,paid_at,manual_claimed_at")
      .or(`paid_at.gte.${since},manual_claimed_at.gte.${since}`).limit(2000),
    db.from("gift_group_contributions")
      .select("public_code,group_id,amount_cents,payment_amount_cents,fee_cents,payment_method,status,paid_at,manual_claimed_at")
      .or(`paid_at.gte.${since},manual_claimed_at.gte.${since}`).limit(2000),
  ]);
  logDbError("daily-summary-orders", ordersRes.error);
  logDbError("daily-summary-contribs", contribsRes.error);
  if (ordersRes.error || contribsRes.error) return fail(req, GENERIC, 500);
  const paidToday = (r: any) => r.paid_at && nyDateKey(new Date(r.paid_at)) === today;
  const claimedToday = (r: any) => r.manual_claimed_at && nyDateKey(new Date(r.manual_claimed_at)) === today;
  const singles = (ordersRes.data ?? []).filter((r: any) =>
    r.payment_method !== "group" && paidToday(r) &&
    ["paid", "fulfilling", "fulfilled", "needs_staff"].includes(r.status));
  const chips = (contribsRes.data ?? []).filter((r: any) => r.status === "paid" && paidToday(r));
  const collected = [...singles, ...chips];
  const sum = (rows: any[], k: string) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);
  const byMethod = ["stripe", "venmo", "zelle"].map((m) => {
    const rows = collected.filter((r: any) => (r.payment_method ?? "stripe") === m);
    return { method: m, count: rows.length, giftCents: sum(rows, "amount_cents"),
      collectedCents: rows.reduce((t, r) => t + (Number(r.payment_amount_cents) || Number(r.amount_cents) || 0), 0) };
  });
  // Mike's Dec 23 2026 test chip-ins (cancelled/expired groups, one
  // still-open test group): never remind staff about these again.
  const summaryTestChipCodes = new Set([
    "GC-BJRHQ3", "GC-CK3RRE", "GC-NSY7QW", "GC-FAJQND", "GC-DA58TY",
  ]);
  const pending = [
    ...(ordersRes.data ?? []).filter((r: any) => r.status === "manual_pending" && claimedToday(r)),
    ...(contribsRes.data ?? []).filter((r: any) => r.status === "manual_pending" && claimedToday(r) &&
      !summaryTestChipCodes.has(r.public_code)),
  ];
  const refundFlagged = [
    ...(ordersRes.data ?? []).filter((r: any) => r.payment_method !== "group" && r.status === "refund_flagged" && paidToday(r)),
    ...(contribsRes.data ?? []).filter((r: any) => r.status === "refund_flagged" && paidToday(r)),
  ];
  // Daily unfinished reminder: OLD items too, not just today's.
  const [oldOrdersRes, oldChipsRes, oldGroupsRes] = await Promise.all([
    db.from("gift_money_orders")
      .select("public_code,amount_cents,payment_method,status,text_status,note_status,manual_claimed_at,created_at,archived_at")
      .or("status.eq.manual_pending,status.eq.needs_staff,text_status.eq.manual_pending,text_status.eq.failed,note_status.eq.failed")
      .is("archived_at", null).order("created_at", { ascending: true }).limit(200),
    db.from("gift_group_contributions")
      .select("public_code,group_id,amount_cents,payment_method,status,manual_claimed_at,created_at")
      .eq("status", "manual_pending").order("created_at", { ascending: true }).limit(200),
    db.from("gift_groups").select("public_code,status,created_at,archived_at")
      .eq("status", "needs_staff").is("archived_at", null).limit(50),
  ]);
  logDbError("daily-unfinished-orders", oldOrdersRes.error);
  logDbError("daily-unfinished-chips", oldChipsRes.error);
  logDbError("daily-unfinished-groups", oldGroupsRes.error);
  const oldOrders = oldOrdersRes.data ?? [];
  // A manual_pending chip-in only needs staff while its group is
  // still live: expired/cancelled/archived groups (and Mike's test
  // codes above) must not keep appearing in the summary email.
  const chipGroupIds = [...new Set((oldChipsRes.data ?? [])
    .map((r: any) => r.group_id).filter(Boolean))];
  let chipGroups: any[] | null = [];
  if (chipGroupIds.length) {
    const chipGroupsRes = await db.from("gift_groups")
      .select("id,status,archived_at").in("id", chipGroupIds).limit(200);
    logDbError("daily-unfinished-chip-groups", chipGroupsRes.error);
    // Lookup failure: keep real pending chips visible (test codes
    // are still excluded) rather than hiding money to check.
    chipGroups = chipGroupsRes.error ? null : (chipGroupsRes.data ?? []);
  }
  const chipGroupById = new Map((chipGroups ?? []).map((g: any) => [g.id, g]));
  const oldChips = (oldChipsRes.data ?? []).filter((r: any) => {
    if (summaryTestChipCodes.has(r.public_code)) return false;
    if (!chipGroups) return true;
    const g = chipGroupById.get(r.group_id);
    return !!g && !g.archived_at && !["expired", "cancelled"].includes(g.status);
  });
  const unfinished = {
    pendingPayments: [
      ...oldOrders.filter((r: any) => r.status === "manual_pending")
        .map((r: any) => `${r.public_code} ${money(r.amount_cents)} ${methodLabel(r.payment_method)}`),
      ...oldChips.map((r: any) => `${r.public_code} ${money(r.amount_cents)} ${methodLabel(r.payment_method)} chip-in`),
    ],
    needsStaff: [
      ...oldOrders.filter((r: any) => r.status === "needs_staff")
        .map((r: any) => `${r.public_code} ${money(r.amount_cents)}`),
      ...(oldGroupsRes.data ?? []).map((r: any) => `${r.public_code} group gift`),
    ],
    textsWaiting: oldOrders.filter((r: any) =>
      ["manual_pending", "failed", "pending"].includes(r.text_status) && r.status === "fulfilled")
      .map((r: any) => `${r.public_code} ${money(r.amount_cents)}`),
    notesFailed: oldOrders.filter((r: any) => r.note_status === "failed")
      .map((r: any) => `${r.public_code} ${money(r.amount_cents)}`),
  };
  // Multi-gift Venmo fee is charged once on the checkout, not per
  // gift, so add today's paid checkout fees to collected/fees.
  // Missing table (pre-migration) must not break the daily email.
  let multiFeesCents = 0;
  const { data: coRows, error: coErr } = await db.from("gift_checkouts")
    .select("fee_cents,paid_at,status").gte("paid_at", since).limit(500);
  if (!coErr) multiFeesCents = (coRows ?? [])
    .filter((r: any) => paidToday(r) && r.status === "paid")
    .reduce((t: number, r: any) => t + (Number(r.fee_cents) || 0), 0);
  const venmoRow = byMethod.find((m) => m.method === "venmo");
  if (venmoRow) venmoRow.collectedCents += multiFeesCents;
  const totalCollectedCents = byMethod.reduce((s, m) => s + m.collectedCents, 0);
  // Stripe fee per payment: multi-gift checkout grouped (30c once).
  const stripePayments = new Map<string, number>();
  for (const r of singles.filter((x:any)=>(x.payment_method??"stripe")==="stripe")) {
    const key = r.checkout_id ? `checkout:${r.checkout_id}` : `single:${r.id ?? r.public_code}`;
    stripePayments.set(key,(stripePayments.get(key)??0)+(Number(r.payment_amount_cents)||Number(r.amount_cents)||0));
  }
  for (const r of chips.filter((x:any)=>(x.payment_method??"stripe")==="stripe")) {
    stripePayments.set(`chip:${r.public_code}`,(Number(r.payment_amount_cents)||Number(r.amount_cents)||0));
  }
  const stripeCollectedCents = byMethod.find((m)=>m.method==="stripe")?.collectedCents ?? 0;
  const stripeFeeCents = [...stripePayments.values()].reduce((t,a)=>t+Math.round(a*0.029)+30,0);
  const stripeNetCents = stripeCollectedCents - stripeFeeCents;
  const netCollectedCents = totalCollectedCents - stripeFeeCents;
  const totalGiftCents = sum(collected, "amount_cents");
  const totalFeesCents = sum(collected, "fee_cents") + multiFeesCents;
  const summary = {
    date: today, totalCollected: money(totalCollectedCents),
    totalCollectedCents, totalGiftCents, totalFeesCents,
    stripePaymentCount: stripePayments.size, stripeCollectedCents,
    stripeFeeCents, stripeNetCents, netCollectedCents, correctedRerun,
    count: collected.length, singleCount: singles.length, groupChipCount: chips.length,
    singleGiftCents: sum(singles, "amount_cents"), groupGiftCents: sum(chips, "amount_cents"),
    byMethod,
    pendingCount: pending.length, pendingGiftCents: sum(pending, "amount_cents"),
    refundFlaggedCount: refundFlagged.length, refundFlaggedGiftCents: sum(refundFlagged, "amount_cents"),
    unfinished: { pendingPayments: unfinished.pendingPayments.length,
      needsStaff: unfinished.needsStaff.length,
      textsWaiting: unfinished.textsWaiting.length,
      notesFailed: unfinished.notesFailed.length },
  };
  if (dryRun) return json(req, { ok: true, dryRun: true, summary });
  if (!RESEND_API_KEY || !GIFT_NOTIFY_EMAILS.length) return fail(req, GENERIC, 500);
  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "long", month: "long", day: "numeric", year: "numeric",
  }).format(now);
  const rows: [string, string][] = [
    ...(correctedRerun ? [["Corrected rerun for today", "Now with the Stripe fee deducted"] as [string,string]] : []),
    ["Exact amount after Stripe fees", money(netCollectedCents)],
    ["Total collected today", money(totalCollectedCents)],
    ["Stripe collected", `${stripePayments.size} payments — ${money(stripeCollectedCents)}`],
    ["Less Stripe fees (2.9% + 30¢ per payment)", `-${money(stripeFeeCents)}`],
    ["Stripe net", money(stripeNetCents)],
    ["Gift certificate amount added to accounts", money(totalGiftCents)],
    ...(totalFeesCents > 0 ? [["Venmo fees collected", money(totalFeesCents)] as [string, string]] : []),
    ["Gifts collected", String(collected.length)],
    ["Single gifts", `${singles.length} — ${money(summary.singleGiftCents)}`],
    ["Group chip-ins", `${chips.length} — ${money(summary.groupGiftCents)}`],
    ...byMethod.filter((m) => m.count > 0).map((m) =>
      [methodLabel(m.method), `${m.count} — ${money(m.collectedCents)} collected`] as [string, string]),
    ["Venmo/Zelle waiting to be checked (not counted)",
      `${pending.length} — ${money(summary.pendingGiftCents)}`],
    ...(refundFlagged.length ? [["Refund/dispute flagged today (not counted)",
      `${refundFlagged.length} — ${money(summary.refundFlaggedGiftCents)}`] as [string, string]] : []),
    ["Still waiting — Venmo/Zelle to check (all days)", unfinished.pendingPayments.length
      ? `${unfinished.pendingPayments.length}: ${unfinished.pendingPayments.slice(0, 20).join(", ")}` : "0"],
    ["Still waiting — needs staff", unfinished.needsStaff.length
      ? `${unfinished.needsStaff.length}: ${unfinished.needsStaff.slice(0, 20).join(", ")}` : "0"],
    ["Still waiting — recipient texts to send", unfinished.textsWaiting.length
      ? `${unfinished.textsWaiting.length}: ${unfinished.textsWaiting.slice(0, 20).join(", ")}` : "0"],
    ...(unfinished.notesFailed.length ? [["Customer notes failed",
      `${unfinished.notesFailed.length}: ${unfinished.notesFailed.slice(0, 20).join(", ")}`] as [string, string]] : []),
  ];
  const esc = (v: unknown) => clean(v, 300).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const r = await fetchTimeout("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: GIFT_EMAIL_FROM, to: GIFT_NOTIFY_EMAILS,
      subject: `${correctedRerun ? "Corrected rerun — " : ""}Gift certificates today: ${money(netCollectedCents)} net after Stripe fees — ${dateLabel}`,
      text: `${correctedRerun ? "Corrected rerun for today — now with the Stripe fee deducted.\n" : ""}Gift certificates today (${dateLabel}): ${money(netCollectedCents)} net after Stripe fees\n` +
        rows.map(([k, v]) => `${k}: ${v}`).join("\n"),
      html: `${correctedRerun ? "<p><b>Corrected rerun for today — now with the Stripe fee deducted.</b></p>" : ""}<h2>Gift certificates today: ${esc(money(netCollectedCents))} net after Stripe fees</h2>` +
        `<p>${esc(dateLabel)} — total as of 6:30 PM.</p><table>` +
        rows.map(([k, v]) => `<tr><td><b>${esc(k)}</b></td><td>${esc(v)}</td></tr>`).join("") +
        `</table><p>Staff page: https://gift.mystrollers.com/staff.html</p>`,
    }),
  });
  if (!r.ok) {
    console.error("gift-money daily-summary email failed", r.status);
    return fail(req, GENERIC, 502);
  }
  await audit("gift-daily-summary", correctedRerun ? `gift-daily-summary-corrected:${today}` : `gift-daily-summary:${today}`,
    { totalCollectedCents, netCollectedCents, stripeFeeCents, stripePaymentCount: stripePayments.size, correctedRerun, count: collected.length, to: GIFT_NOTIFY_EMAILS.length });
  return json(req, { ok: true, sent: true, summary });
}

// ---------- sample emails to orders1 (Mike Dec 20 2026) ----------
// One SAMPLE copy of every gift email type, fake data only, sent only
// to the staff notify list (orders1). Gated by the same cron secret.
// All types below are live (Mike approved the samples Dec 20 2026).
// Resend throttles bursts (429), so sends are paced and retried with
// backoff; optional 1-based inclusive {start, end} range resends only
// a subset (e.g. the ones that failed) without duplicating the rest.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function sampleEmails(req: Request, b: any = {}) {
  const given = req.headers.get("x-gift-cron-secret") ?? "";
  if (!DAILY_SUMMARY_SECRET || !timingSafeEq(given, DAILY_SUMMARY_SECRET))
    return fail(req, GENERIC, 403);
  if (!RESEND_API_KEY || !GIFT_NOTIFY_EMAILS.length) return fail(req, GENERIC, 500);
  const table = (rows: [string, string][]) => `<table>` +
    rows.map(([k, v]) => `<tr><td><b>${escHtml(k)}</b></td><td>${escHtml(v)}</td></tr>`).join("") + `</table>`;
  const staffRows = (headline: string, method: string, pay: string): [string, string][] => [
    ["Gift", "GM-SAMPLE"], ["Amount", "$100"], ["Paid by", method],
    ["Payment to check", pay], ["From (giver)", "Sample Giver"],
    ["Buyer", "Sample Buyer 718-555-0100"], ["Recipient", "Sample Recipient"],
    ["Recipient cell", "718-555-0101"], ["Message", "Mazal Tov on your baby"],
    ["Status", headline], ["Customer note", "done"], ["Recipient text", "manual_pending"],
    ["Lightspeed sale", "123456"],
  ];
  const groupBody = (headline: string) =>
    `<h2>${escHtml(headline)}</h2><p><b>Sample group gift</b> · goal $500 · collected $350 · ` +
    `organizer Sample Organizer 718-555-0102<br>Recipient Sample Recipient 718-555-0101</p>` +
    `<p>Sample One $100 Card paid<br>Sample Two $150 Venmo paid<br>Sample Three $100 Zelle manual_pending</p>` +
    `<p>Staff page: https://gift.mystrollers.com/staff.html</p>`;
  const receipt = (method: string, fee: string, total: string, code: string, status: string) => ({
    subject: `Baby Central gift certificate receipt — $100 (${code})`,
    html: `<h2>Thank you, Sample!</h2><p>Your Baby Central gift certificate payment is confirmed.</p>` +
      `<p>${escHtml(status)}</p>` + table([
        ["Gift amount", "$100"], ...(fee ? [["Venmo fees", fee] as [string, string]] : []),
        ["Total paid", total], ["Paid by", method], ["For", "Sample R."],
        ["From", "Sample Giver"], ["Message", "Mazal Tov on your baby"],
        ["Gift code", code], ["Payment confirmed", "December 20, 2026, 1:00 AM EST"],
      ]) + `<p>Questions? Call Baby Central at 718-372-2229.<br>Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223</p>`,
  });
  const added = "The $100 gift certificate has been added to Sample R.'s Baby Central account.";
  const samples: { subject: string; html: string }[] = [
    ...[
      ["PENDING — CHECK VENMO before adding money", "Venmo", "$102 (includes $2 fee)"],
      ["PENDING — CHECK ZELLE before adding money", "Zelle", "$100"],
      ["Gift certificate added", "Card", "$100"],
      ["Gift certificate NEEDS STAFF", "Zelle", "$100"],
      ["Gift certificate refund/dispute — check before removing", "Card", "$100"],
    ].map(([h, m, p]) => ({
      subject: `Gift certificate $100 from Sample Giver to Sample Recipient — ${h}`,
      html: `<h2>${escHtml(h)}</h2>` + table(staffRows(h, m, p)) +
        `<p>Staff page: https://gift.mystrollers.com/staff.html</p>`,
    })),
    receipt("Card", "", "$100", "GM-SAMPLE", added),
    receipt("Venmo", "$2", "$102", "GM-SAMPLE", added),
    receipt("Zelle", "", "$100", "GM-SAMPLE", added),
    receipt("Venmo", "$2", "$102", "GC-SAMPLE",
      "Your $100 chip-in is counted toward the group gift for Sample R."),
    ...[
      "Group gift started (hidden link)",
      "PENDING — CHECK VENMO chip-in GC-SAMPLE before counting it",
      "Group gift complete — money added, text queued",
      "Group gift ended — nothing collected, no deposit",
      "Group gift NEEDS STAFF — final order failed",
      "Group gift NEEDS STAFF — deposit did not finish",
      "Group chip refund/dispute — check before removing",
    ].map((h) => ({
      subject: `Group gift GG-SAMPLE for Sample Recipient — ${h}`, html: groupBody(h),
    })),
    {
      subject: "Gift certificates collected today: $350 — Sunday, December 20, 2026",
      html: `<h2>Gift certificates collected today: $350</h2><p>Sunday, December 20, 2026 — total as of 6:30 PM.</p>` +
        table([["Total collected today", "$350"], ["Gift certificate amount", "$348"],
          ["Venmo fees collected", "$2"], ["Gifts collected", "4"], ["Single gifts", "2 — $198"],
          ["Group chip-ins", "2 — $150"], ["Card", "2 — $200 collected"],
          ["Venmo", "1 — $102 collected"], ["Zelle", "1 — $48 collected"],
          ["Venmo/Zelle waiting to be checked (not counted)", "1 — $50"]]) +
        `<p>Staff page: https://gift.mystrollers.com/staff.html</p>`,
    },
    // Organizer / buyer / staff-alert types (live).
    ...[
      ["Organizer: group created", "Your group gift for Sample R. is ready. Share this link: https://gift.mystrollers.com/group.html?g=GG-SAMPLE"],
      ["Organizer: someone chipped in", "Sample One chipped in $100. Collected so far: $350 of $500."],
      ["Organizer: group finished", "Your group gift finished. $350 was added to Sample R.'s Baby Central account."],
      ["Buyer: I Paid received", "We received your Venmo payment claim for $102. We will confirm it, then add the $100 gift certificate."],
      ["Buyer: payment not seen", "We could not find your payment yet. Please check the amount and gift code GM-SAMPLE, or call Baby Central at 718-372-2229."],
      ["Buyer: refund/dispute", "Your $100 gift certificate payment was refunded/disputed. Please call Baby Central at 718-372-2229 if you have questions."],
      ["Staff: amount mismatch", "Card payment amount does not match gift GM-SAMPLE. Check before adding money."],
      ["Daily unfinished reminder (in 6:30 PM email)", "Still waiting: 2 Venmo/Zelle to check, 1 gift needs staff, 3 recipient texts to send."],
    ].map(([h, body]) => ({
      subject: h,
      html: `<h2>${escHtml(h)}</h2><p>${escHtml(body)}</p>`,
    })),
  ];
  const start = Math.min(samples.length, Math.max(1, Math.floor(Number(b.start ?? b.from)) || 1));
  const end = Math.min(samples.length, Math.max(start, Math.floor(Number(b.end ?? b.to)) || samples.length));
  let sent = 0; const failed: { n: number; subject: string; error: string }[] = [];
  for (let i = start - 1; i < end; i++) {
    const s = samples[i];
    let lastErr = "";
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await sleep(Math.min(8000, 1000 * 2 ** (attempt - 1)));
      try {
        const r = await fetchTimeout("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: GIFT_EMAIL_FROM, to: GIFT_NOTIFY_EMAILS,
            subject: `[SAMPLE ${i + 1}/${samples.length}] ${s.subject}`,
            html: `<p><b>SAMPLE — fake data, no real gift.</b></p>` + s.html,
            text: `SAMPLE — fake data, no real gift.\n${s.subject}`,
          }),
        });
        if (r.ok) { sent++; lastErr = ""; break; }
        lastErr = `resend ${r.status}`;
        // Retry only throttle/server errors; other 4xx will not fix themselves.
        if (r.status !== 429 && r.status < 500) break;
        const retryAfter = Number(r.headers.get("retry-after"));
        if (retryAfter > 0) await sleep(Math.min(10000, retryAfter * 1000));
      } catch (e) { lastErr = String((e as Error)?.message ?? e).slice(0, 120); }
    }
    if (lastErr) failed.push({ n: i + 1, subject: s.subject, error: lastErr });
    // Pace under Resend's per-second limit between samples.
    if (i < end - 1) await sleep(650);
  }
  await audit("gift-sample-emails", `gift-sample-emails:${Date.now()}`,
    { sent, failed: failed.length, start, end, total: samples.length });
  return json(req, { ok: failed.length === 0, sent, total: samples.length, start, end, failed });
}


// ---------- Muse auto-sends recipient texts in Ikeono ----------
// Mike Dec 21 2026: Muse checks every 10 min 9AM-9PM ET (never
// Shabbat/holidays; that gate lives in the cron, not here), sends
// the exact waiting text in the Ikeono web inbox, then marks it
// sent. Both actions need an ECDSA P-256 signature from Muse's
// local private key (never leaves Mike's machine): headers
// x-muse-timestamp (unix seconds, 5-min window) and
// x-muse-signature (base64url raw r||s over
// `${action}:${codeOrEmpty}:${timestamp}`). Only the public key
// below lives here, so no secret is stored in Supabase.
// Pending = fulfilled + manual_pending + not
// archived, oldest first. Mark is conditional on manual_pending
// so a staff send in between can never be double-marked, and
// already-sent returns ok already:true (idempotent retry).
const MUSE_TEXT_PUBLIC_JWK = { kty: "EC", crv: "P-256",
  x: "0fTtQus6xkcXIJNmyi57aoFnYO1-b45sNL2w_MiYCug", y: "pXfJ8gJiGu7S_DqKJo-ciMaJRfZbB-bQYMTHudh0v58" };
let museTextKeyPromise: Promise<CryptoKey> | null = null;
const museTextKey = () => museTextKeyPromise ??= crypto.subtle.importKey(
  "jwk", MUSE_TEXT_PUBLIC_JWK,
  { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
const b64urlBytes = (s: string) => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/")
    .padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
async function museTextAuthed(req: Request, action: string, code: string) {
  const tsRaw = req.headers.get("x-muse-timestamp") ?? "";
  const sigRaw = req.headers.get("x-muse-signature") ?? "";
  if (!/^\d{1,12}$/.test(tsRaw) || !sigRaw) return false;
  const ts = Number(tsRaw);
  if (Math.abs(Date.now() / 1000 - ts) > 300) return false;
  let sig: Uint8Array;
  try { sig = b64urlBytes(sigRaw); } catch { return false; }
  if (sig.length !== 64) return false;
  try {
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, await museTextKey(), sig,
      new TextEncoder().encode(`${action}:${code}:${tsRaw}`));
  } catch { return false; }
}
async function musePendingTexts(req: Request) {
  if (!(await museTextAuthed(req, "muse-pending-texts", "")))
    return fail(req, GENERIC, 403);
  const { data, error } = await db.from("gift_money_orders")
    .select("public_code,recipient_name,recipient_phone,from_name,message,amount_cents,payment_method,created_at")
    .eq("text_status", "manual_pending").eq("status", "fulfilled")
    .is("archived_at", null)
    .order("created_at", { ascending: true }).limit(20);
  if (error) { logDbError("muse-pending-texts", error); return fail(req, GENERIC, 500); }
  return json(req, { ok: true, count: (data ?? []).length,
    texts: (data ?? []).map((o: any) => ({
      public_code: o.public_code,
      recipient_name: o.recipient_name,
      recipient_phone: digits(o.recipient_phone),
      amount_cents: o.amount_cents,
      message: recipientText(o),
      created_at: o.created_at,
    })) });
}
async function museMarkTextSent(req: Request, b: any) {
  const code = clean(b?.code, 20);
  if (!(await museTextAuthed(req, "muse-mark-text-sent", code)))
    return fail(req, GENERIC, 403);
  if (!code) return json(req, { ok: false, reason: "missing_code" });
  const { data: order, error: findError } = await db.from("gift_money_orders")
    .select("public_code,text_status,error").eq("public_code", code).maybeSingle();
  if (findError) { logDbError("muse-mark-text-sent-find", findError); return fail(req, GENERIC, 500); }
  if (!order) return json(req, { ok: false, reason: "not_found", code });
  if (["manual_sent", "sent"].includes(order.text_status))
    return json(req, { ok: true, already: true, code });
  if (order.text_status !== "manual_pending")
    return json(req, { ok: false, reason: "not_pending", code, text_status: order.text_status });
  const now = new Date().toISOString();
  const { data: updated, error } = await db.from("gift_money_orders").update({
    text_status: "manual_sent", text_provider: "ikeono-muse",
    text_sent_at: now, error: stripTextWaitingError(order.error),
    updated_at: now,
  }).eq("public_code", code).eq("text_status", "manual_pending")
    .select("public_code").maybeSingle();
  if (error) { logDbError("muse-mark-text-sent", error); return fail(req, GENERIC, 500); }
  if (!updated) return json(req, { ok: false, reason: "not_pending", code });
  await audit("gift-text-muse-sent", `gift:${code}`, { provider: "ikeono-muse" });
  return json(req, { ok: true, code });
}


// ---------- Muse auto birth WhatsApp image (Mike Dec 23 2026) ----------
// After staff approve a live parent announcement WITH WhatsApp
// permission, Muse (15-min cron, blackout-gated in the cron) makes
// the pretty announcement image and sends it to Mike in chat; Mike
// posts it himself in the WhatsApp Channel. Friend-posted rows and
// WhatsApp "No" never qualify (friend consent is forced off at
// submit). Same ECDSA signature auth as muse-pending-texts; only
// names/kind/date leave the backend, never the phone. Mark-sent is
// conditional on whatsapp_image_sent_at still being null, so an
// image is never made twice for the same baby. Existing approved
// babies were backfilled as sent by sql/birth-whatsapp-image-
// migration.sql (Ralph/Fortune images were already made by hand).
async function musePendingBirthImages(req: Request) {
  if (!(await museTextAuthed(req, "muse-pending-birth-images", "")))
    return fail(req, GENERIC, 403);
  const { data, error } = await db.from("birth_announcements")
    .select("public_code,parent_name,baby_name,kind,birth_date,created_at,decided_at")
    .eq("mode", "live").eq("status", "approved")
    .eq("whatsapp_permission", true)
    .or("submitted_by.is.null,submitted_by.eq.parent,parent_yes_whatsapp_at.not.is.null")
    .is("whatsapp_image_sent_at", null)
    .order("decided_at", { ascending: true }).limit(10);
  if (error) {
    logDbError("muse-pending-birth-images", error);
    return json(req, { ok: false, configured: false,
      reason: "setup_pending", babies: [] });
  }
  return json(req, { ok: true, configured: true,
    count: (data ?? []).length,
    babies: (data ?? []).map((r: any) => ({
      code: r.public_code, parentName: r.parent_name,
      babyName: r.baby_name ?? "", kind: r.kind,
      birthDate: r.birth_date, createdAt: r.created_at,
      decidedAt: r.decided_at })) });
}
async function museMarkBirthImageSent(req: Request, b: any) {
  const code = clean(b?.code, 20).toUpperCase();
  if (!(await museTextAuthed(req, "muse-mark-birth-image-sent", code)))
    return fail(req, GENERIC, 403);
  if (!code) return json(req, { ok: false, reason: "missing_code" });
  const { data: row, error: findError } = await db.from("birth_announcements")
    .select("public_code,status,whatsapp_permission,submitted_by,parent_yes_whatsapp_at,whatsapp_image_sent_at")
    .eq("public_code", code).maybeSingle();
  if (findError) {
    logDbError("muse-mark-birth-image-sent-find", findError);
    return json(req, { ok: false, configured: false, reason: "setup_pending", code });
  }
  if (!row) return json(req, { ok: false, reason: "not_found", code });
  if (row.whatsapp_image_sent_at)
    return json(req, { ok: true, already: true, code });
  if (row.status !== "approved" || !row.whatsapp_permission ||
      (row.submitted_by === "friend" && !row.parent_yes_whatsapp_at))
    return json(req, { ok: false, reason: "not_eligible", code });
  const now = new Date().toISOString();
  const { data: updated, error } = await db.from("birth_announcements").update({
    whatsapp_image_sent_at: now, updated_at: now,
  }).eq("public_code", code).is("whatsapp_image_sent_at", null)
    .select("public_code").maybeSingle();
  if (error) { logDbError("muse-mark-birth-image-sent", error); return fail(req, GENERIC, 500); }
  if (!updated) return json(req, { ok: true, already: true, code });
  await audit("birth-whatsapp-image-sent", `birth:${code}`, {});
  return json(req, { ok: true, code });
}



// ---------- birth welcome BABY gift card (Mike Dec 22 2026) ----------
// Parent fills birth announcement -> staff approve first -> Lightspeed
// gift card BABY-MMDDYY-#### $10 (twins $20), date = expiry.
// Staff know BABY code =
// purchase must be $100 or more; customer redeems it like a normal
// gift card in the Lightspeed sale (NO staff-page redeem step, and
// Lightspeed itself does not block under-$100 or enforce expiry --
// both are staff rules, written in the card name/description and the
// customer note). Expires 60 days after approval (staff rule; Mike Dec 22 2026). Cards already issued keep the expiry date stored on their row.
// Exact cell checked first: existing name+cell used, different
// name/archived/unchecked held, clean no-account adds the new
// Lightspeed customer on approve (Mike Dec 22 2026). Another baby later may get another card; same baby
// twice blocked. TEST mode: fake BABY code only, never touches
// Lightspeed, no text. DB columns keep coupon_* names (already live).
const BIRTH_COUPON_MIN_CENTS = 10000; // staff rule: purchase >= $100
const BIRTH_COUPON_EXPIRY_DAYS = 60;
const FRIEND_GIFT_CENTS = 500; // friend thank-you $5 (Mike Dec 22 2026)
const birthIsTwins = (kind: string) => String(kind || "").startsWith("twins");
const birthCouponCents = (kind: string) => birthIsTwins(kind) ? 2000 : 1000;
const birthKindLabel = (kind: string) => ({
  boy: "Boy", girl: "Girl", twins: "Twins",
  twins_boys: "Twin boys", twins_girls: "Twin girls",
  twins_boy_girl: "Twin boy + girl",
} as Record<string, string>)[kind] || kind;
// Mike Dec 22 2026: expiry date IN the code, numbers only:
// BABY-MMDDYY-#### (e.g. approved 12-22-2026, expires 02-20-2027
// -> BABY-022027-4839). Staff read expiry right off the code.
// #### is random 0000-9999; coupon_code is unique in DB, approve
// retries a fresh code on a duplicate/unique collision. Existing
// issued codes (BABY-123456, older letter codes) stay valid and
// unchanged (validation below still accepts them; retry reuses
// the stored code, never re-mints).
const birthGiftCardCode = (expiryIso: string, prefix = "BABY") => {
  const d = new Date(expiryIso);
  const mmddyy = String(d.getUTCMonth() + 1).padStart(2, "0") +
    String(d.getUTCDate()).padStart(2, "0") +
    String(d.getUTCFullYear()).slice(2);
  return `${prefix}-${mmddyy}-` +
    String(Math.floor(Math.random() * 10000)).padStart(4, "0");
};
const birthCodeValid = (code: string) =>
  /^BABY-\d{6}-\d{4}$/.test(code) || /^BABY-[A-Z0-9]{6}$/.test(code);
const friendCodeValid = (code: string) => /^FRIEND-\d{6}-\d{4}$/.test(code);
// Human dates MM-DD-YYYY everywhere staff/parents see them (Mike
// Dec 22 2026); DB/API keep ISO YYYY-MM-DD.
const birthDateLabel = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getUTCMonth() + 1).padStart(2, "0")}-` +
    `${String(d.getUTCDate()).padStart(2, "0")}-${d.getUTCFullYear()}`;
};
// Expiry = approval calendar date in Brooklyn (America/New_York)
// + 60 days, stored at noon UTC on that date so the MM-DD-YYYY
// label is the same everywhere. Good through that date (staff
// rule). Existing rows keep their stored coupon_expires_at.
const birthTodayLabel = (now = new Date()) => {
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric",
    month: "2-digit", day: "2-digit",
  }).format(now).split("-");
  return `${m}-${d}-${y}`;
};
// Mike Dec 23 2026 (approved sample): parents' Lightspeed note
// says what they had, so staff know boy/girl/twins at a glance:
// "[12-23-2026] Had a baby boy - Isaac - born 12-20-2026."
// Baby name / birth date drop out cleanly when blank. Parents'
// account only (incl. friend-submitted after staff call-confirm);
// the friend's own thank-you note is unchanged. New approvals
// only -- already-approved babies keep their old note.
const birthBabyNoteLine = (row: any) => {
  const what = ({
    boy: "a baby boy", girl: "a baby girl", twins: "twins",
    twins_boys: "twin boys", twins_girls: "twin girls",
    twins_boy_girl: "twin boy + girl",
  } as Record<string, string>)[clean(row?.kind, 30)] || "a baby";
  const name = clean(row?.baby_name, 80);
  const bornRaw = clean(row?.birth_date, 30);
  const born = /^\d{4}-\d{2}-\d{2}/.test(bornRaw)
    ? birthDateLabel(bornRaw) : "";
  return `[${birthTodayLabel()}] Had ${what}` +
    (name ? ` - ${name}` : "") + (born ? ` - born ${born}` : "") + ".";
};
const birthExpiryIso = (now = new Date()) => {
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric",
    month: "2-digit", day: "2-digit",
  }).format(now).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + BIRTH_COUPON_EXPIRY_DAYS, 12))
    .toISOString();
};
// Parent name typed on the form vs Lightspeed account name: at least
// one name token (len>=3) from the form must appear in the account
// name (couples write both names; account may hold only one).
function birthNameMatches(parentName: string, accountName: string): boolean {
  const acct = normalizeName(accountName).split(" ").filter(Boolean);
  return normalizeName(parentName).split(" ")
    .filter((t) => t.length >= 3).some((t) => acct.includes(t));
}
// Exact-cell Lightspeed match (same proven last-4 query + exact
// verify as gift search). Active AND archived accounts are checked
// before any new customer is created, so an archived duplicate is
// held for staff instead of silently duplicated.
async function birthMatchAccount(parentName: string, cell: string) {
  const exact = (rows: any[]) => rows.filter((c) =>
    customerPhones(c).some((ph: any) => phoneDigits(ph.number) === cell));
  const urls = [false, true].flatMap((archived) =>
    ["Contact.mobile", "Contact.phoneHome", "Contact.phoneWork"].map((f) =>
      `Customer.json?load_relations=["Contact"]&archived=${archived}&limit=100&` +
      `${f}=${likePattern(`%${cell.slice(-4)}%`)}`));
  const fetched = await fetchCustomerPages(urls, 5,
    (rows) => exact(rows).length >= 8, true);
  const matches = exact(fetched.customers);
  if (!matches.length)
    return { matchStatus: (fetched.failures || fetched.truncated) ? "unchecked" : "no_account",
      customerId: null as string | null, matchedName: "", created: false };
  const active = matches.filter(notArchived);
  const named = active.filter((c) => birthNameMatches(parentName, fullName(c)));
  if (named.length)
    return { matchStatus: named.length > 1 ? "multiple" : "matched",
      customerId: String(named[0].customerID), matchedName: fullName(named[0]),
      created: false };
  if (active.length)
    return { matchStatus: "name_mismatch", customerId: null,
      matchedName: fullName(active[0]), created: false };
  return { matchStatus: "archived_account", customerId: null,
    matchedName: fullName(matches[0]), created: false };
}
type BirthCustomerMatch = { matchStatus: string; customerId: string | null;
  matchedName: string; created: boolean };
// Mike Dec 22 2026: staff approve adds the new customer to
// Lightspeed automatically when the exact cell is not there, then
// the gift card is made. Safety order is fixed: (1) exact-cell
// duplicate check, (2) existing cell under a different name /
// archived / unchecked = HOLD, never create, (3) only a clean
// no_account creates. Retry cannot duplicate: a DB claim
// (optimistic updated_at) stops two staff creating at once, the
// exact cell is re-checked after the claim and again after any
// create error/lost response, and a created customerID is saved
// on the row immediately and re-verified by id on retry.
async function birthEnsureCustomer(row: any, target: "parents" | "friend",
    name: string, cell: string): Promise<BirthCustomerMatch> {
  const friend = target === "friend";
  const statusField = friend ? "friend_match_status" : "match_status";
  const idField = friend ? "friend_customer_id" : "matched_customer_id";
  const nameField = friend ? "friend_matched_name" : "matched_name";
  const errorField = friend ? "friend_error" : "error";
  const codeField = friend ? "friend_code" : "coupon_code";
  const who = friend ? "friend" : "parents";
  const saveMatch = async (m: BirthCustomerMatch, error: string | null) => {
    const { error: saveErr } = await db.from("birth_announcements").update({
      [statusField]: m.matchStatus, [idField]: m.customerId,
      [nameField]: m.matchedName, [errorField]: error,
      updated_at: new Date().toISOString(),
    }).eq("public_code", row.public_code).is(codeField, null);
    if (saveErr) throw new LsError("birth-customer-save", 0,
      `customer ${m.customerId ?? ""} found/created but saving it failed - tap approve again, exact cell is checked first so no duplicate`);
    row[statusField] = m.matchStatus; row[idField] = m.customerId;
    row[nameField] = m.matchedName; row[errorField] = error;
  };
  // Retry with a saved customerID: verify that exact customer
  // (cell + name) instead of searching/creating again. A changed
  // parents cell falls through to a fresh exact-cell check.
  const savedId = clean(row[idField], 20);
  if (savedId && ["created", "created_unverified", "matched", "multiple"]
      .includes(row[statusField])) {
    let cust: any = null;
    try {
      const d = await ls(`Customer/${savedId}.json?load_relations=["Contact"]`,
        {}, "birth-customer-verify");
      cust = d?.Customer;
    } catch { return { matchStatus: "unchecked", customerId: null,
      matchedName: "", created: false }; }
    if (cust && customerPhones(cust).some((ph: any) =>
        phoneDigits(ph.number) === cell)) {
      if (!notArchived(cust))
        return { matchStatus: "archived_account", customerId: null,
          matchedName: fullName(cust), created: false };
      if (!birthNameMatches(name, fullName(cust)))
        return { matchStatus: "name_mismatch", customerId: null,
          matchedName: fullName(cust), created: false };
      const m = { matchStatus: row[statusField] === "created_unverified"
          ? "created" : row[statusField], customerId: savedId,
        matchedName: fullName(cust),
        created: String(row[statusField]).startsWith("created") };
      await saveMatch(m, null);
      return m;
    }
  }
  let match = await birthMatchAccount(name, cell);
  if (match.matchStatus !== "no_account") return match;
  // Clean no_account only: claim this approval before creating.
  // eq(updated_at) is the optimistic lock - of two staff tapping
  // at once exactly one claim wins; a claim older than 2 minutes
  // (crashed attempt) may be reclaimed the same way.
  const claimAge = Date.now() - new Date(row.updated_at ?? 0).getTime();
  if (row[statusField] === "creating_customer" && claimAge < 120_000)
    return { matchStatus: "unchecked", customerId: null, matchedName: "",
      created: false };
  const { data: claimed, error: claimErr } = await db
    .from("birth_announcements").update({
      [statusField]: "creating_customer", [idField]: null,
      [nameField]: clean(name, 160),
      [errorField]: `Adding new ${who} customer to Lightspeed...`,
      updated_at: new Date().toISOString(),
    }).eq("public_code", row.public_code).is(codeField, null)
    .eq("updated_at", row.updated_at).select("public_code").maybeSingle();
  if (claimErr) { logDbError("birth-customer-claim", claimErr);
    throw new LsError("birth-customer-claim", 0,
      "could not claim this approval - tap approve again in a minute"); }
  if (!claimed)
    return { matchStatus: "unchecked", customerId: null, matchedName: "",
      created: false };
  row[statusField] = "creating_customer";
  // Re-check exact cell after the claim: another path may have
  // added this customer between the first check and the claim.
  match = await birthMatchAccount(name, cell);
  if (match.matchStatus !== "no_account") {
    if (["matched", "multiple"].includes(match.matchStatus))
      await saveMatch(match, null);
    return match;
  }
  const parts = clean(name, 160).split(/\s+/).filter(Boolean);
  let createdCust: any = null;
  try {
    // Kiosk-proven payload (findOrCreateCustomer) + Lightspeed
    // R-Series Relations example. No email was submitted.
    const created = await ls("Customer.json", { method: "POST",
      body: JSON.stringify({
        firstName: parts[0] || clean(name, 80),
        lastName: parts.slice(1).join(" "),
        Contact: { Phones: { ContactPhone: [
          { number: cell, useType: "Mobile" }] } },
      }) }, "birth-customer-create");
    createdCust = created?.Customer;
  } catch (e) {
    // Lost response may still have created the customer: exact
    // cell re-check decides, never a blind second POST.
    const again = await birthMatchAccount(name, cell);
    if (["matched", "multiple"].includes(again.matchStatus)) {
      await saveMatch(again, null);
      return again;
    }
    if (again.matchStatus !== "no_account") return again;
    const msg = e instanceof LsError ? `${e.stage}: ${e.lsMessage}` : GENERIC;
    throw new LsError("birth-customer-create", 0,
      `could not add new ${who} customer to Lightspeed (${msg}) - tap approve again, exact cell is checked first so no duplicate`);
  }
  const customerId = clean(createdCust?.customerID, 20);
  if (!customerId) {
    const again = await birthMatchAccount(name, cell);
    if (["matched", "multiple"].includes(again.matchStatus)) {
      await saveMatch(again, null);
      return again;
    }
    throw new LsError("birth-customer-create", 0,
      `Lightspeed did not return the new ${who} customer - tap approve again, exact cell is checked first so no duplicate`);
  }
  // Verify the created customer carries the exact cell + name
  // before any gift card. POST response first, read-back if the
  // response has no Contact phones.
  let verifyCust = createdCust;
  if (!customerPhones(verifyCust).length) {
    try {
      const d = await ls(`Customer/${customerId}.json?load_relations=["Contact"]`,
        {}, "birth-customer-verify");
      verifyCust = d?.Customer ?? verifyCust;
    } catch { /* saved as created_unverified below */ }
  }
  const exactCell = customerPhones(verifyCust).some((ph: any) =>
    phoneDigits(ph.number) === cell);
  if (!exactCell || !birthNameMatches(name, fullName(verifyCust))) {
    const held = { matchStatus: "created_unverified", customerId,
      matchedName: fullName(verifyCust) || clean(name, 160), created: true };
    await saveMatch(held,
      `New ${who} customer was added to Lightspeed but could not be verified yet. Tap approve again - the same customer is re-checked, no duplicate.`);
    throw new LsError("birth-customer-verify", 0,
      `new ${who} customer added but not verified yet - tap approve again, no duplicate will be made`);
  }
  const done = { matchStatus: "created", customerId,
    matchedName: fullName(verifyCust) || clean(name, 160), created: true };
  await saveMatch(done, null);
  return done;
}
const birthStaffError = (v: any) => String(v ?? "")
  .replace("Held: no Lightspeed account with this cell. Add the parents, then approve.",
    "New customer will be added to Lightspeed when you approve.")
  .replace("Held: no Lightspeed account with the friend cell. Add the friend, then approve friend $5.",
    "New customer will be added to Lightspeed when you approve friend $5.") || null;
const birthStaffView = (r: any) => ({
  code: r.public_code, mode: r.mode, status: r.status,
  submittedBy: r.submitted_by === "friend" ? "friend" : "parent",
  submitterName: r.submitter_name ?? "", submitterCell: r.submitter_cell ?? "",
  parentName: r.parent_name, cell: r.cell, cellLast4: String(r.cell ?? "").slice(-4),
  babyName: r.baby_name, kind: r.kind, birthDate: r.birth_date,
  parentConfirm: !!r.parent_confirm, tvPermission: !!r.tv_permission,
  tvStatus: r.tv_status ?? (r.tv_permission &&
    (r.submitted_by !== "friend" || r.parent_yes_tv_at) ? "waiting" : "none"),
  parentYesTvAt: r.parent_yes_tv_at ?? null,
  parentYesWhatsappAt: r.parent_yes_whatsapp_at ?? null,
  parentYesBy: r.parent_yes_by ?? null,
  tvDecidedBy: r.tv_decided_by ?? null, tvDecidedAt: r.tv_decided_at ?? null,
  whatsappPermission: !!r.whatsapp_permission, welcomeText: !!r.welcome_text,
  photoAttached: !!r.photo_attached, matchStatus: r.match_status,
  matchedName: r.matched_name, duplicateWarning: r.duplicate_warning,
  couponCode: r.coupon_code, coupon: r.coupon_cents ? money(r.coupon_cents) : null,
  couponCents: r.coupon_cents, couponMin: money(r.coupon_min_cents ?? BIRTH_COUPON_MIN_CENTS),
  couponStatus: r.coupon_status, couponExpiresAt: r.coupon_expires_at,
  redeemedAt: r.redeemed_at, redeemedBy: r.redeemed_by,
  redeemedSale: r.redeemed_sale_cents ? money(r.redeemed_sale_cents) : null,
  friendCode: r.friend_code ?? null, friendGift: r.friend_cents ? money(r.friend_cents) : null,
  friendCents: r.friend_cents ?? null, friendStatus: r.friend_status ?? null,
  friendExpiresAt: r.friend_expires_at ?? null,
  friendMatchStatus: r.friend_match_status ?? null,
  friendMatchedName: r.friend_matched_name ?? "", friendError: birthStaffError(r.friend_error),
  archived: !!r.archived_at, archivedAt: r.archived_at ?? null,
  archivedBy: r.archived_by ?? null,
  decidedBy: r.decided_by, decidedAt: r.decided_at,
  rejectReason: r.reject_reason, error: birthStaffError(r.error), createdAt: r.created_at,
});

// Live only: create + fund the real Lightspeed gift card.
// Tutorial (developers.lightspeedhq.com/retail/tutorials/gift-cards/,
// re-checked Dec 22 2026 after Mike's live error): a gift card is
// NOT tied to a customer — POST CreditAccount {name, code,
// description} (customerID returns "0"), then fund with POST Sale
// carrying NO customerID and a -amount "Gift Card" paymentType leg
// (creditAccountID = card), PUT completed with +amount collected
// leg (here the store-funded "Birth Welcome Gift Card" tender),
// then balance must read exactly -amount. Attaching the parent as
// sale customerID with a Credit Account leg 400s: "SalePayment.
// creditAccountID=13038 != Customer.creditAccountID=1" — LS
// validates that leg against the SALE customer's own credit
// account, which is the account-deposit shape, not a gift card.
// Idempotent/retry-safe: LS ids saved on the row as soon as known;
// the failed create saved no sale, balance stays 0, so Retry reuses
// the same card/code and creates the corrected sale — never a
// second card, never double-fund (balance must be 0 or -amount).
async function appendBirthCustomerNote(customerId: string, line: string,
    code: string): Promise<boolean> {
  try {
    const readNotes = () => ls(
      `Customer/${customerId}.json?load_relations=["Note"]`, {}, "birth-note-read");
    const d = await readNotes();
    if (notesIncludeCode(d?.Customer, code)) return true;
    const existing = clean(noteTexts(d?.Customer)[0] ?? "", 20000);
    await ls(`Customer/${customerId}.json`, { method: "PUT",
      body: JSON.stringify({ Note: {
        note: (existing ? existing + "\n" + line : line).slice(-8000),
        isPublic: false } }) }, "birth-note-update");
    const check = await readNotes();
    return notesIncludeCode(check?.Customer, code);
  } catch (e) {
    console.error("gift-money birth note failed", code,
      e instanceof LsError ? `${e.stage} ${e.status} ${e.lsMessage}` : "");
    return false;
  }
}
async function createBirthGiftCard(row: any, who: "parents" | "friend" = "parents"): Promise<{ noteOk: boolean }> {
  const isFriendCard = who === "friend";
  const cardField = isFriendCard ? "friend_ls_credit_account_id" : "ls_credit_account_id";
  const saleField = isFriendCard ? "friend_ls_sale_id" : "ls_sale_id";
  if (!(cardField in row) || !(saleField in row))
    throw new LsError("birth-setup", 0,
      "run sql/birth-friend5-migration.sql in Supabase first");
  const customerId = clean(isFriendCard ? row.friend_customer_id : row.matched_customer_id, 20);
  const code = clean(isFriendCard ? row.friend_code : row.coupon_code, 24).toUpperCase();
  const cents = isFriendCard ? (Number(row.friend_cents) || FRIEND_GIFT_CENTS)
    : (Number(row.coupon_cents) || birthCouponCents(row.kind));
  const amount = cents / 100;
  if (!customerId || !(isFriendCard ? friendCodeValid(code) : birthCodeValid(code)))
    throw new LsError("birth-setup", 0,
      isFriendCard ? "missing matched friend or FRIEND code" : "missing matched customer or BABY code");
  const expiry = birthDateLabel((isFriendCard ? row.friend_expires_at : row.coupon_expires_at) ?? birthExpiryIso());
  const rule = isFriendCard
    ? `Friend Thank You ${money(cents)} gift card - purchase $100 or more - expires ${expiry}`
    : `Birth Welcome ${money(cents)} gift card - purchase $100 or more - expires ${expiry}`;
  let cardId = clean(row[cardField], 20);
  if (!cardId) {
    const created = await ls("CreditAccount.json", { method: "POST",
      // No customerID: gift cards are not tied to a customer.
      body: JSON.stringify({ name: rule, code, description: rule }),
    }, "birth-giftcard-create");
    const card = created?.CreditAccount;
    cardId = clean(card?.creditAccountID, 20);
    if (!cardId || !isTrue(card?.giftCard))
      throw new LsError("birth-giftcard-create", 0,
        "Lightspeed did not return a gift card");
    const { error } = await db.from("birth_announcements")
      .update({ [cardField]: cardId,
        updated_at: new Date().toISOString() })
      .eq("public_code", row.public_code);
    if (error) throw new LsError("birth-save-card", 0,
      `gift card ${code} created in Lightspeed (id ${cardId}) but saving it failed - do not approve again, tell Muse`);
  }
  // Name + description carry the staff rule where POS staff see
  // the card. PUT on every create/retry so a card created before
  // a wording change still shows exact expiry + $100 rule; the
  // stored coupon_expires_at (original promise) is what prints.
  await ls(`CreditAccount/${cardId}.json`, { method: "PUT",
    body: JSON.stringify({ name: rule, description:
      `${rule}. ${isFriendCard ? "FRIEND" : "BABY"} code: staff check purchase is $100+ and date is on/before ${expiry} before redeeming. Announcement ${row.public_code}.` }),
  }, "birth-giftcard-description").catch((e) =>
    console.error("gift-money birth card description failed",
      e instanceof LsError ? e.lsMessage : ""));
  const cardNow = await ls(`CreditAccount/${cardId}.json`, {}, "birth-giftcard-read");
  const cardAcct = cardNow?.CreditAccount;
  if (!cardAcct || !isTrue(cardAcct.giftCard) || !notArchived(cardAcct))
    throw new LsError("birth-giftcard-read", 0, "gift card missing/archived in Lightspeed");
  const balance = Number(cardAcct.balance) || 0;
  if (Math.abs(balance + amount) < 0.005) {
    // Already funded (retry after a lost response): verify only.
  } else if (Math.abs(balance) < 0.005) {
    const types = await paymentTypes("birth");
    if (!types.giftCard)
      throw new LsError("payment-types", 0, "Gift Card payment type not found");
    let saleId = clean(row[saleField], 20);
    if (!saleId) {
      // NO customerID on this sale (see header): with a customer
      // attached LS rejects the gift-card leg against that
      // customer's own creditAccountID.
      const sale = await ls("Sale.json", { method: "POST",
        body: JSON.stringify({ shopID: await shopId(),
          employeeID: await employeeId(), registerID: await registerId(),
          SalePayments: { SalePayment: [{ amount: -amount,
            paymentTypeID: types.giftCard, creditAccountID: cardId }] } }),
      }, "birth-giftcard-sale-create");
      saleId = String(sale.Sale.saleID);
      const { error } = await db.from("birth_announcements")
        .update({ [saleField]: saleId, updated_at: new Date().toISOString() })
        .eq("public_code", row.public_code);
      if (error) throw new LsError("birth-save-sale", 0,
        `funding sale ${saleId} created but saving it failed - do not approve again, tell Muse`);
    }
    const existing = await ls(`Sale/${saleId}.json?load_relations=["SalePayments"]`,
      {}, "birth-giftcard-sale-read");
    const payments = asArray(existing?.Sale?.SalePayments?.SalePayment)
      .filter((x: any) => !isTrue(x.archived));
    const depositLeg = payments.some((x: any) =>
      Math.abs(Number(x.amount) + amount) < 0.005 &&
      // Gift Card leg (correct) or Credit Account leg (a sale
      // created before this fix) — either funds this card once.
      [types.giftCard, types.credit].includes(String(x.paymentTypeID)) &&
      String(x.creditAccountID ?? cardId) === cardId);
    if (!depositLeg)
      throw new LsError("birth-giftcard-sale-read", 0,
        `funding sale ${saleId} has no deposit leg for this card - needs staff/Muse, not retrying blind`);
    const alreadyCollected = payments.some((x: any) =>
      Number(x.amount) > 0 && Math.abs(Number(x.amount) - amount) < 0.005 &&
      String(x.paymentTypeID) === types.gift);
    if (!isTrue(existing?.Sale?.completed))
      await ls(`Sale/${saleId}.json`, { method: "PUT",
        body: JSON.stringify(alreadyCollected ? { completed: true } : {
          completed: true, SalePayments: { SalePayment: [{
            amount, paymentTypeID: types.gift }] } }),
      }, "birth-giftcard-sale-complete");
    const after = await ls(`CreditAccount/${cardId}.json`, {}, "birth-giftcard-verify");
    const balanceAfter = Number(after?.CreditAccount?.balance) || 0;
    if (Math.abs(balanceAfter + amount) >= 0.005)
      throw new LsError("birth-giftcard-verify", 0,
        `gift card balance is ${balanceAfter}, expected ${-amount} - needs staff/Muse`);
  } else {
    throw new LsError("birth-giftcard-verify", 0,
      `gift card balance is ${balance}, expected 0 or ${-amount} - needs staff/Muse`);
  }
  const noteOk = await appendBirthCustomerNote(customerId,
    isFriendCard
      ? `[${birthTodayLabel()}] Friend thank-you gift card ${code} ${money(cents)} - use on purchase $100 or more - expires ${expiry} (${row.public_code})`
      : `${birthBabyNoteLine(row)}\nBirth welcome gift card ${code} ${money(cents)} - use on purchase $100 or more - expires ${expiry} (${row.public_code})`,
    code);
  return { noteOk };
}
async function staffBirthList(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  // No shared gift-staff IP rate limit (an): signed-in staff only.
  // loadAll audits burned 3 counts/load toward 120/hr, blanking all boxes.
  const mode = b.mode === "live" ? "live" : "test";
  const { data, error } = await db.from("birth_announcements").select("*")
    .eq("mode", mode).order("created_at", { ascending: false }).limit(100);
  if (error) { logDbError("staff-birth-list", error);
    return fail(req, "Birth welcome setup is pending: run sql/birth-welcome-migration.sql in Supabase first.", 503); }
  const rows = data ?? [];
  const rank = (r: any) => r.archived_at ? 2 : (r.status === "pending" || r.status === "needs_staff" ||
    r.status === "announcement_approved" || r.coupon_status === "needs_staff" ||
    r.friend_status === "needs_staff" ||
    (r.submitted_by === "friend" && r.status !== "rejected" &&
      (!r.friend_code || !r.coupon_code))) ? 0 : 1;
  rows.sort((a: any, c: any) => rank(a) - rank(c) ||
    String(c.created_at).localeCompare(String(a.created_at)));
  return json(req, { ok: true, mode,
    waiting: rows.filter((r: any) => rank(r) === 0).length,
    announcements: rows.map(birthStaffView) });
}
async function staffBirthApprove(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  // No shared gift-staff rate limit here (ah): staff loadAll audits
  // search+registries under gift-staff:ip, so normal testing tripped
  // 120/hr and Archive failed GENERIC. Authenticated staff only.
  const code = clean(b.code, 20).toUpperCase();
  const { data: row, error: findErr } = await db.from("birth_announcements")
    .select("*").eq("public_code", code).maybeSingle();
  if (findErr) { logDbError("staff-birth-approve-find", findErr);
    return fail(req, "Birth welcome setup is pending: run sql/birth-welcome-migration.sql in Supabase first.", 503); }
  if (!row) return fail(req, "Announcement not found.", 404);
  if (row.archived_at) {
    // Staff action on an archived birth brings it back (hide only;
    // cards/money unchanged) so follow-up text/copy stays visible.
    await db.from("birth_announcements").update({
      archived_at: null, archived_by: null, updated_at: new Date().toISOString(),
    }).eq("public_code", code);
    row.archived_at = null; row.archived_by = null;
  }
  if (row.status === "approved" && row.coupon_status === "active")
    return json(req, { ok: true, already: true, announcement: birthStaffView(row),
      message: `Already approved. Gift card ${row.coupon_code}.` });
  if (row.status === "approved" && row.mode === "live" &&
      ["creating", "needs_staff"].includes(row.coupon_status)) {
    // Retry of a half-finished live card: reuse BABY code + saved LS
    // ids, never mint a second card for this baby.
    try {
      const { noteOk } = await createBirthGiftCard(row);
      const { data: updated } = await db.from("birth_announcements").update({
        coupon_status: "active", error: noteOk ? null :
          "Gift card ready. Customer note did not verify - add by hand.",
        updated_at: new Date().toISOString(),
      }).eq("public_code", code).select("*").maybeSingle();
      await audit("birth-welcome-approved", `birth:${code}`,
        { by: staff.name, mode: "live", coupon: row.coupon_code, retry: true });
      return json(req, { ok: true, announcement: birthStaffView(updated ?? row),
        message: `Gift card ${row.coupon_code} ready in Lightspeed: ${money(row.coupon_cents)}, purchase $100 or more, expires ${birthDateLabel(row.coupon_expires_at)}. Text the parents their BABY code (staff send manually).` });
    } catch (e) {
      const msg = e instanceof LsError ? `${e.stage}: ${e.lsMessage}` : GENERIC;
      await db.from("birth_announcements").update({ coupon_status: "needs_staff",
        error: `Gift card not finished: ${msg}. Tap Retry gift card.`,
        updated_at: new Date().toISOString() }).eq("public_code", code);
      return fail(req, `Gift card not finished: ${msg}. Tap Retry gift card.`, 502);
    }
  }
  if (row.status === "rejected") return fail(req, "This announcement was rejected.", 409);
  const target = b.target === "friend" ? "friend"
    : b.target === "parents" ? "parents"
    : row.submitted_by === "friend" ? "friend" : "parents";
  if (target === "friend") {
    // Friend thank-you $5 (Mike Dec 22 2026): FRIEND-MMDDYY-####,
    // expiry +60 days in the code, $100+ staff rule. Friend name +
    // cell must match a Lightspeed account or HELD. Separate from
    // the parents $10/$20 (staff call parents, then approve parents).
    if (row.submitted_by !== "friend")
      return fail(req, "This was posted by the parents, not a friend.", 409);
    if (row.friend_status === "active" && row.friend_code)
      return json(req, { ok: true, already: true, announcement: birthStaffView(row),
        message: `Already approved. Friend gift card ${row.friend_code}.` });
    if (row.mode === "live" && row.friend_code &&
        ["creating", "needs_staff"].includes(row.friend_status)) {
      try {
        const { noteOk } = await createBirthGiftCard(row, "friend");
        const { data: upd } = await db.from("birth_announcements").update({
          friend_status: "active", friend_error: noteOk ? null :
            "Friend gift card ready. Customer note did not verify - add by hand.",
          updated_at: new Date().toISOString(),
        }).eq("public_code", code).select("*").maybeSingle();
        await audit("birth-friend-approved", `birth:${code}`,
          { by: staff.name, mode: "live", friendCode: row.friend_code, retry: true });
        return json(req, { ok: true, announcement: birthStaffView(upd ?? row),
          message: `Friend gift card ${row.friend_code} ready in Lightspeed: $5, purchase $100 or more, expires ${birthDateLabel(row.friend_expires_at)}. Text the friend their FRIEND code (staff send manually).` });
      } catch (e) {
        const msg = e instanceof LsError ? `${e.stage}: ${e.lsMessage}` : GENERIC;
        await db.from("birth_announcements").update({ friend_status: "needs_staff",
          friend_error: `Friend gift card not finished: ${msg}. Tap Retry friend gift card.`,
          updated_at: new Date().toISOString() }).eq("public_code", code);
        return fail(req, `Friend gift card not finished: ${msg}. Tap Retry friend gift card.`, 502);
      }
    }
    // One $5 per friend per baby: same friend cell + birth date +
    // parents cell already got a FRIEND card -> no second.
    const { data: fDupRows } = await db.from("birth_announcements")
      .select("public_code,friend_code,kind,cell")
      .eq("mode", row.mode).eq("submitter_cell", row.submitter_cell)
      .eq("birth_date", row.birth_date)
      .not("friend_code", "is", null).neq("public_code", code);
    const fDup = (fDupRows ?? []).find((r: any) =>
      (r.kind === row.kind || (birthIsTwins(r.kind) && birthIsTwins(row.kind))) &&
      (r.cell || "") === (row.cell || ""));
    if (fDup) return fail(req,
      `Duplicate: this friend already got $5 gift card ${fDup.friend_code} (${fDup.public_code}) for this baby. No second $5.`, 409);
    let fMatch: BirthCustomerMatch = { matchStatus: "test",
      customerId: null, matchedName: "", created: false };
    if (row.mode === "live") {
      try {
        fMatch = await birthEnsureCustomer(row, "friend",
          row.submitter_name, row.submitter_cell);
      } catch (e) {
        const msg = e instanceof LsError ? e.lsMessage : GENERIC;
        await db.from("birth_announcements").update({
          friend_status: "needs_staff", friend_error: msg,
          updated_at: new Date().toISOString() }).eq("public_code", code);
        return fail(req, msg, 502);
      }
      if (!["matched", "multiple", "created"].includes(fMatch.matchStatus)) {
        await db.from("birth_announcements").update({
          friend_status: "needs_staff",
          friend_match_status: fMatch.matchStatus,
          friend_matched_name: fMatch.matchedName,
          friend_error: fMatch.matchStatus === "name_mismatch"
            ? "Held: friend cell belongs to a different name in Lightspeed. Call the friend to confirm."
            : fMatch.matchStatus === "archived_account"
            ? "Held: friend cell is on an archived Lightspeed customer. Unarchive or fix that customer, then approve friend $5. No duplicate was added."
            : "Held: could not check Lightspeed. Try approve friend $5 again in a minute.",
          updated_at: new Date().toISOString() }).eq("public_code", code);
        return fail(req, fMatch.matchStatus === "name_mismatch"
          ? "Held: friend cell is under a different name. Call the friend before approving $5."
          : fMatch.matchStatus === "archived_account"
          ? "Held: friend cell is on an archived customer. No duplicate was added."
          : "Held: Lightspeed check failed. Try again in a minute.", 409);
      }
    }
    const fNow = new Date();
    const fExpires = birthExpiryIso(fNow);
    for (let attempt = 0; attempt < 10; attempt++) {
      const fCode = birthGiftCardCode(fExpires, "FRIEND");
      const { data: upd, error } = await db.from("birth_announcements").update({
        friend_code: fCode, friend_cents: FRIEND_GIFT_CENTS,
        friend_status: row.mode === "live" ? "creating" : "active",
        friend_expires_at: fExpires, friend_customer_id: fMatch.customerId,
        friend_match_status: row.mode === "live" ? fMatch.matchStatus : "test",
        friend_matched_name: fMatch.matchedName, friend_error: null,
        tv_permission: !!row.parent_yes_tv_at,
        tv_status: row.parent_yes_tv_at
          ? (row.tv_status === "on" ? "on" : "waiting") : "none",
        whatsapp_permission: !!row.parent_yes_whatsapp_at,
        welcome_text: false,
        updated_at: fNow.toISOString(),
      }).eq("public_code", code).is("friend_code", null).neq("status", "rejected")
        .select("*").maybeSingle();
      if (!error && upd) {
        if (row.mode === "live") {
          try {
            const { noteOk } = await createBirthGiftCard(upd, "friend");
            const { data: done } = await db.from("birth_announcements").update({
              friend_status: "active", friend_error: noteOk ? null :
                "Friend gift card ready. Customer note did not verify - add by hand.",
              updated_at: new Date().toISOString(),
            }).eq("public_code", code).select("*").maybeSingle();
            await audit("birth-friend-approved", `birth:${code}`,
              { by: staff.name, mode: "live", friendCode: fCode,
                customerCreated: fMatch.created });
            return json(req, { ok: true, announcement: birthStaffView(done ?? upd),
              message: `${fMatch.created ? "New customer added to Lightspeed. " : ""}Friend gift card ${fCode} ready in Lightspeed: $5, purchase $100 or more, expires ${birthDateLabel(upd.friend_expires_at)}. Text the friend their FRIEND code (staff send manually). Parents $10/$20 still needs staff call + approve parents.` });
          } catch (e) {
            const msg = e instanceof LsError ? `${e.stage}: ${e.lsMessage}` : GENERIC;
            await db.from("birth_announcements").update({
              friend_status: "needs_staff",
              friend_error: `Friend gift card not finished: ${msg}. Tap Retry friend gift card.`,
              updated_at: new Date().toISOString() }).eq("public_code", code);
            return fail(req, `Friend gift card not finished: ${msg}. Tap Retry friend gift card.`, 502);
          }
        }
        await audit("birth-friend-approved", `birth:${code}`,
          { by: staff.name, mode: row.mode, friendCode: fCode });
        return json(req, { ok: true, announcement: birthStaffView(upd),
          message: `TEST friend gift card ${fCode}: $5, purchase $100 or more, expires ${birthDateLabel(upd.friend_expires_at)}. Test only - no real gift card made, no text sent.` });
      }
      if (error && !/duplicate|unique/i.test(error.message ?? "")) {
        logDbError("staff-birth-approve-friend", error); return fail(req, GENERIC, 500);
      }
      if (!error && !upd) break;
    }
    const { data: againF } = await db.from("birth_announcements").select("*")
      .eq("public_code", code).maybeSingle();
    if (againF?.friend_code)
      return json(req, { ok: true, already: true, announcement: birthStaffView(againF),
        message: `Already approved. Friend gift card ${againF.friend_code}.` });
    return fail(req, "Could not approve friend $5. Refresh the queue and try again.", 409);
  }
  const staffConfirmedParents = b.staffConfirmedParents === true;
  if (row.submitted_by === "friend" && !staffConfirmedParents)
    return fail(req, "Call the parents first, then tap: Parents confirmed — approve gift card.", 409);
  if (row.submitted_by !== "friend" && !row.parent_confirm)
    return fail(req, "Held: form did not confirm 'I am the parent'. Call the parents before approving.", 409);
  const parentsCell = digits(b.parentsCell) || row.cell;
  if (parentsCell.length !== 10)
    return fail(req, "Parents cell needed: call the parents, get their 10-digit cell, then approve parents.", 409);
  if (parentsCell !== row.cell) {
    const { error: cellErr } = await db.from("birth_announcements")
      .update({ cell: parentsCell, updated_at: new Date().toISOString() })
      .eq("public_code", code);
    if (cellErr) { logDbError("staff-birth-parents-cell", cellErr); return fail(req, GENERIC, 500); }
    row.cell = parentsCell; row.updated_at = new Date().toISOString();
  }
  // Same baby already approved (same mode+cell+birth date+kind)?
  const { data: dupRows } = await db.from("birth_announcements").select("public_code,coupon_code,kind")
    .eq("mode", row.mode).eq("cell", row.cell).eq("birth_date", row.birth_date)
    .eq("status", "approved").not("coupon_code", "is", null).neq("public_code", code);
  const dup = (dupRows ?? []).find((r: any) => r.kind === row.kind ||
    (birthIsTwins(r.kind) && birthIsTwins(row.kind)));
  if (dup) return fail(req,
    `Duplicate: this baby already got gift card ${dup.coupon_code} (${dup.public_code}). No second gift card.`, 409);
  // Live: exact cell first. Existing name+cell = use it; cell
  // under a different name / archived / unchecked = HOLD; clean
  // no_account = add the new customer, then the gift card.
  // Test: no Lightspeed write ever; match is shown as TEST only.
  let match: BirthCustomerMatch = { matchStatus: row.match_status,
    customerId: row.matched_customer_id, matchedName: row.matched_name,
    created: false };
  if (row.mode === "live") {
    try {
      match = await birthEnsureCustomer(row, "parents", row.parent_name, row.cell);
    } catch (e) {
      const msg = e instanceof LsError ? e.lsMessage : GENERIC;
      await db.from("birth_announcements").update({ status: "needs_staff",
        error: msg, updated_at: new Date().toISOString() })
        .eq("public_code", code);
      return fail(req, msg, 502);
    }
    if (!["matched", "multiple", "created"].includes(match.matchStatus)) {
      await db.from("birth_announcements").update({ status: "needs_staff",
        match_status: match.matchStatus, matched_name: match.matchedName,
        error: match.matchStatus === "name_mismatch"
          ? "Held: cell belongs to a different name in Lightspeed. Call the parents to confirm."
          : match.matchStatus === "archived_account"
          ? "Held: this cell is on an archived Lightspeed customer. Unarchive or fix that customer, then approve. No duplicate was added."
          : "Held: could not check Lightspeed. Try approve again in a minute.",
        updated_at: new Date().toISOString() }).eq("public_code", code);
      return fail(req, match.matchStatus === "name_mismatch"
        ? "Held: this cell is under a different name. Call the parents before approving."
        : match.matchStatus === "archived_account"
        ? "Held: this cell is on an archived customer. No duplicate was added."
        : "Held: Lightspeed check failed. Try again in a minute.", 409);
    }
  }
  const now = new Date();
  const couponCents = birthCouponCents(row.kind);
  // Conditional claim pending/needs_staff -> approved: double-tap or
  // two staff mint exactly one coupon.
  const expiresAt = birthExpiryIso(now);
  for (let attempt = 0; attempt < 10; attempt++) {
    const coupon = birthGiftCardCode(expiresAt);
    const { data: updated, error } = await db.from("birth_announcements").update({
      status: "approved", match_status: row.mode === "live" ? match.matchStatus : "test",
      matched_customer_id: match.customerId, matched_name: match.matchedName,
      coupon_code: coupon, coupon_cents: couponCents,
      coupon_min_cents: BIRTH_COUPON_MIN_CENTS,
      coupon_status: row.mode === "live" ? "creating" : "active",
      coupon_expires_at: expiresAt,
      decided_by: staff.name, decided_at: now.toISOString(), error: null,
      updated_at: now.toISOString(),
    }).eq("public_code", code).is("coupon_code", null).neq("status", "rejected")
      .select("*").maybeSingle();
    if (!error && updated) {
      if (row.mode === "live") {
        try {
          const { noteOk } = await createBirthGiftCard(updated);
          const { data: done } = await db.from("birth_announcements").update({
            coupon_status: "active", error: noteOk ? null :
              "Gift card ready. Customer note did not verify - add by hand.",
            updated_at: new Date().toISOString(),
          }).eq("public_code", code).select("*").maybeSingle();
          await audit("birth-welcome-approved", `birth:${code}`,
            { by: staff.name, mode: "live", coupon, couponCents,
              customerCreated: match.created });
          return json(req, { ok: true, announcement: birthStaffView(done ?? updated),
            message: `${match.created ? "New customer added to Lightspeed. " : ""}Gift card ${coupon} ready in Lightspeed: ${money(couponCents)}, purchase $100 or more, expires ${birthDateLabel(updated.coupon_expires_at)}. Text the parents their BABY code (staff send manually).` });
        } catch (e) {
          const msg = e instanceof LsError ? `${e.stage}: ${e.lsMessage}` : GENERIC;
          await db.from("birth_announcements").update({
            coupon_status: "needs_staff",
            error: `Gift card not finished: ${msg}. Tap Retry gift card.`,
            updated_at: new Date().toISOString() }).eq("public_code", code);
          return fail(req, `Gift card not finished: ${msg}. Tap Retry gift card.`, 502);
        }
      }
      await audit("birth-welcome-approved", `birth:${code}`,
        { by: staff.name, mode: row.mode, coupon, couponCents });
      return json(req, { ok: true, announcement: birthStaffView(updated),
        message: `TEST gift card ${coupon}: ${money(couponCents)} Lightspeed gift card, purchase $100 or more, expires ${birthDateLabel(updated.coupon_expires_at)}. Test only - no real gift card made, no text sent.` });
    }
    if (error && !/duplicate|unique/i.test(error.message ?? "")) {
      logDbError("staff-birth-approve", error); return fail(req, GENERIC, 500);
    }
    if (!error && !updated) break; // lost the claim race
  }
  const { data: again } = await db.from("birth_announcements").select("*")
    .eq("public_code", code).maybeSingle();
  if (again?.status === "approved")
    return json(req, { ok: true, already: true, announcement: birthStaffView(again),
      message: `Already approved. Gift card ${again.coupon_code}.` });
  return fail(req, "Could not approve. Refresh the queue and try again.", 409);
}
async function staffBirthReject(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const code = clean(b.code, 20).toUpperCase();
  const reason = clean(b.reason, 120) || "Rejected by staff";
  const now = new Date().toISOString();
  const { data: updated, error } = await db.from("birth_announcements").update({
    status: "rejected", reject_reason: reason, decided_by: staff.name,
    decided_at: now, updated_at: now, archived_at: null, archived_by: null,
  }).eq("public_code", code).in("status", ["pending", "needs_staff", "announcement_approved"])
    .is("coupon_code", null).is("friend_code", null)
    .select("*").maybeSingle();
  if (error) { logDbError("staff-birth-reject", error); return fail(req, GENERIC, 500); }
  if (!updated) return fail(req, "Not waiting for approval (already decided?).", 409);
  await audit("birth-welcome-rejected", `birth:${code}`, { by: staff.name, reason });
  return json(req, { ok: true, announcement: birthStaffView(updated),
    message: "Rejected. No gift card, nothing sent." });
}
async function staffBirthArchive(req: Request, b: any, ip: string, archiving: boolean) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  // No shared gift-staff rate limit here (ah): staff loadAll audits
  // search+registries under gift-staff:ip, so normal testing tripped
  // 120/hr and Archive failed GENERIC. Authenticated staff only.
  const code = clean(b.code, 20).toUpperCase();
  const { data: row, error: findErr } = await db.from("birth_announcements")
    .select("*").eq("public_code", code).maybeSingle();
  if (findErr) { logDbError("staff-birth-archive-find", findErr);
    return fail(req, `Archive did not save (${findErr.code ?? "db"}: ${String(findErr.message ?? findErr).slice(0,160)}). Tell Muse this message.`, 503); }
  if (!row) return fail(req, "Announcement not found.", 404);
  if (archiving && row.archived_at)
    return json(req, { ok: true, archived: true, message: "Already archived.", announcement: birthStaffView(row) });
  if (!archiving && !row.archived_at)
    return json(req, { ok: true, archived: false, message: "Not archived.", announcement: birthStaffView(row) });
  const now = new Date().toISOString();
  let q = db.from("birth_announcements").update({
    archived_at: archiving ? now : null,
    archived_by: archiving ? staff.name : null,
    updated_at: now,
  }).eq("public_code", code);
  q = archiving ? q.is("archived_at", null) : q.not("archived_at", "is", null);
  const { data: updated, error } = await q.select("*").maybeSingle();
  if (error) { logDbError("staff-birth-archive", error);
    return fail(req, `Archive did not save (${error.code ?? "db"}: ${String(error.message ?? error).slice(0,160)}). Tell Muse this message.`, 503); }
  if (!updated) return fail(req, "This birth just changed. Refresh and try again.", 409);
  await audit(archiving ? "birth-archived" : "birth-unarchived",
    `birth:${code}`, { by: staff.name, status: row.status });
  return json(req, { ok: true, archived: archiving, announcement: birthStaffView(updated),
    message: archiving
      ? "Archived. Hidden unless Show archived is on. Gift cards and money did not change."
      : "Moved back to the list." });
}
// Babies TV (Mike Dec 22 2026): parent birth form + TV permission YES
// lands in Waiting; staff tap Show on TV / Hide in staff boxes. Friend
// posts and TV NO can never show. Public tv-babies feed (names/kind/date
// only, never phone) is merged into the Dimples TV board.
async function staffBirthTv(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const code = clean(b.code, 20).toUpperCase();
  const tvStatus = clean(b.tvStatus, 10).toLowerCase();
  if (!["waiting", "on", "hidden"].includes(tvStatus))
    return fail(req, "Pick Show on TV or Hide.");
  const { data: row, error: findErr } = await db.from("birth_announcements")
    .select("*").eq("public_code", code).maybeSingle();
  if (findErr) { logDbError("staff-birth-tv-find", findErr);
    return fail(req, "Babies TV setup is pending: run sql/babies-tv-migration.sql in Supabase first.", 503); }
  if (!row) return fail(req, "Announcement not found.", 404);
  if (!row.tv_permission ||
      (row.submitted_by === "friend" && !row.parent_yes_tv_at))
    return fail(req, "No TV permission from the parents - this baby cannot go on TV. Call the parents first.", 409);
  if (row.status === "rejected")
    return fail(req, "This announcement was rejected - it cannot go on TV.", 409);
  if (row.mode !== "live")
    return fail(req, "Test announcement - it cannot go on the real TV.", 409);
  const now = new Date().toISOString();
  const { data: updated, error } = await db.from("birth_announcements").update({
    tv_status: tvStatus, tv_decided_by: staff.name, tv_decided_at: now,
    updated_at: now,
  }).eq("public_code", code).select("*").maybeSingle();
  if (error) { logDbError("staff-birth-tv", error);
    return fail(req, "Babies TV setup is pending: run sql/babies-tv-migration.sql in Supabase first.", 503); }
  await audit("birth-tv-" + tvStatus, `birth:${code}`, { by: staff.name });
  return json(req, { ok: true, announcement: birthStaffView(updated),
    message: tvStatus === "on" ? "On TV ✓ The board picks it up within a minute."
      : tvStatus === "hidden" ? "Hidden from TV. It stays off until staff tap Show on TV."
      : "Back to Waiting for staff." });
}
// Parent said YES (Mike Dec 23 2026): parent text asks WhatsApp/TV
// when permission is No (incl. friend-sent). Staff tap the matching
// button only when the PARENTS themselves said yes. Sets permission;
// TV baby goes to Waiting (staff still tap Show on TV); WhatsApp
// baby becomes eligible for the auto image to Mike. Unarchives so
// the baby is not hidden from staff action.
async function staffBirthParentYes(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const code = clean(b.code, 20).toUpperCase();
  const channel = clean(b.channel, 10).toLowerCase();
  if (!["whatsapp", "tv", "both"].includes(channel))
    return fail(req, "Pick WhatsApp or TV.");
  const { data: row, error: findErr } = await db.from("birth_announcements")
    .select("*").eq("public_code", code).maybeSingle();
  if (findErr) { logDbError("staff-birth-parent-yes-find", findErr);
    return fail(req, "Parent YES setup is pending: run sql/birth-parent-yes-migration.sql in Supabase first.", 503); }
  if (!row) return fail(req, "Announcement not found.", 404);
  if (row.status === "rejected")
    return fail(req, "This announcement was rejected - permission cannot be added.", 409);
  const now = new Date().toISOString();
  const upd: any = { parent_yes_by: staff.name, updated_at: now,
    archived_at: null, archived_by: null };
  if (channel === "whatsapp" || channel === "both") {
    upd.whatsapp_permission = true;
    upd.parent_yes_whatsapp_at = row.parent_yes_whatsapp_at ?? now;
  }
  if (channel === "tv" || channel === "both") {
    upd.tv_permission = true;
    upd.parent_yes_tv_at = row.parent_yes_tv_at ?? now;
    upd.tv_status = row.tv_status === "on" ? "on" : "waiting";
  }
  const { data: updated, error } = await db.from("birth_announcements")
    .update(upd).eq("public_code", code).select("*").maybeSingle();
  if (error) { logDbError("staff-birth-parent-yes", error);
    return fail(req, "Parent YES setup is pending: run sql/birth-parent-yes-migration.sql in Supabase first.", 503); }
  await audit("birth-parent-yes-" + channel, `birth:${code}`,
    { by: staff.name, submittedBy: row.submitted_by ?? "parent" });
  const parts = [];
  if (channel === "whatsapp" || channel === "both")
    parts.push("WhatsApp YES saved - announcement image will be made for Mike to post");
  if (channel === "tv" || channel === "both")
    parts.push(updated?.tv_status === "on" ? "TV YES saved - already on TV"
      : "TV YES saved - baby is in Babies TV Waiting, tap Show on TV");
  return json(req, { ok: true, announcement: birthStaffView(updated ?? row),
    message: "Parent YES saved ✓ " + parts.join(". ") + "." });
}

// Edit a live announcement / Babies TV baby (Mike Dec 25 2026: list
// the ones that are live and edit if needed). Display fields only +
// TV/WhatsApp permission correction. Gift cards/money never change.
// Checking YES = staff asserting the PARENTS said yes (stamps
// parent_yes_* like staff-birth-parent-yes); unchecking TV takes the
// baby off TV (tv_status none).
const BIRTH_KINDS = ["boy", "girl", "twins", "twins_boys", "twins_girls", "twins_boy_girl"];
function birthEditFields(b: any) {
  const parent = clean(b?.parentName, 100);
  const baby = clean(b?.babyName, 100);
  const kind = clean(b?.kind, 20).toLowerCase();
  const birthDate = clean(b?.birthDate, 10);
  const cell = digits(b?.cell);
  if (!parent) return { error: "Parents' names are needed (with last name)." };
  if (!BIRTH_KINDS.includes(kind))
    return { error: "Choose Boy, Girl, or Twins (twin boys, twin girls, or twin boy + girl)." };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate) || isNaN(Date.parse(birthDate)))
    return { error: "Enter the birth date." };
  if (cell && cell.length !== 10)
    return { error: "Parents' cell must be 10 digits, or leave it blank." };
  return { parent, baby, kind, birthDate, cell };
}
async function staffBirthEdit(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const code = clean(b.code, 20).toUpperCase();
  const f: any = birthEditFields(b);
  if (f.error) return fail(req, f.error);
  const { data: row, error: findErr } = await db.from("birth_announcements")
    .select("*").eq("public_code", code).maybeSingle();
  if (findErr) { logDbError("staff-birth-edit-find", findErr); return fail(req, GENERIC, 500); }
  if (!row) return fail(req, "Announcement not found.", 404);
  const now = new Date().toISOString();
  const upd: any = { parent_name: f.parent, baby_name: f.baby, kind: f.kind,
    birth_date: f.birthDate, cell: f.cell, updated_at: now };
  if (typeof b.tvPermission === "boolean") {
    if (b.tvPermission) {
      upd.tv_permission = true;
      upd.parent_yes_tv_at = row.parent_yes_tv_at ?? now;
      upd.parent_yes_by = staff.name;
      upd.tv_status = ["on", "hidden", "waiting"].includes(row.tv_status)
        ? row.tv_status : "waiting";
    } else { upd.tv_permission = false; upd.tv_status = "none"; }
  }
  if (typeof b.whatsappPermission === "boolean") {
    if (b.whatsappPermission) {
      upd.whatsapp_permission = true;
      upd.parent_yes_whatsapp_at = row.parent_yes_whatsapp_at ?? now;
      upd.parent_yes_by = staff.name;
    } else upd.whatsapp_permission = false;
  }
  const { data: updated, error } = await db.from("birth_announcements")
    .update(upd).eq("public_code", code).select("*").maybeSingle();
  if (error) { logDbError("staff-birth-edit", error); return fail(req, GENERIC, 500); }
  await audit("birth-edited", `birth:${code}`, { by: staff.name,
    parentName: f.parent, babyName: f.baby, kind: f.kind, birthDate: f.birthDate,
    tvPermission: upd.tv_permission ?? row.tv_permission,
    whatsappPermission: upd.whatsapp_permission ?? row.whatsapp_permission });
  return json(req, { ok: true, announcement: birthStaffView(updated ?? row),
    message: "Saved ✓" + ((updated?.tv_status ?? row.tv_status) === "on"
      ? " The TV board picks it up within a minute." : "") +
      " Gift cards and money did not change." });
}
// Manual entry (Mike Dec 25 2026): staff add a baby by hand, e.g. one
// that never came through the birth form. Announcement/TV only - NO
// gift card is made and it never enters the approval queue
// (status 'manual'). Parents must have said YES to TV to show it.
async function staffBirthManual(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const f: any = birthEditFields(b);
  if (f.error) return fail(req, f.error);
  const tvYes = b?.tvPermission === true;
  const waYes = b?.whatsappPermission === true;
  const showNow = b?.showNow === true;
  if (showNow && !tvYes)
    return fail(req, "Parents must say YES to Babies TV before the baby can show on TV. Check the TV YES box only if the parents said yes.");
  const { data: sameDay } = await db.from("birth_announcements")
    .select("public_code,parent_name,status,archived_at")
    .eq("mode", "live").eq("birth_date", f.birthDate).eq("kind", f.kind).limit(50);
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const dup = (sameDay ?? []).find((r: any) =>
    r.status !== "rejected" && !r.archived_at && norm(r.parent_name) === norm(f.parent));
  if (dup) return fail(req,
    `Already on the list (${dup.public_code}) - edit that one instead of adding it again.`, 409);
  const now = new Date().toISOString();
  const row: any = {
    mode: "live", parent_name: f.parent, cell: f.cell, baby_name: f.baby,
    kind: f.kind, birth_date: f.birthDate, submitted_by: "staff",
    submitter_name: staff.name, submitter_cell: "", parent_confirm: false,
    tv_permission: tvYes, whatsapp_permission: waYes, welcome_text: false,
    photo_attached: false, status: "manual", match_status: "manual",
    duplicate_warning: "", decided_by: staff.name, decided_at: now,
    tv_status: showNow ? "on" : tvYes ? "waiting" : "none",
    tv_decided_by: staff.name, tv_decided_at: now,
    parent_yes_tv_at: tvYes ? now : null,
    parent_yes_whatsapp_at: waYes ? now : null,
    parent_yes_by: tvYes || waYes ? staff.name : null,
  };
  let inserted: any = null, lastErr: any = null;
  for (let i = 0; i < 3 && !inserted; i++) {
    const code = "BN-" + Math.random().toString(36).slice(2, 8).toUpperCase();
    const { data, error } = await db.from("birth_announcements")
      .insert({ ...row, public_code: code }).select("*").maybeSingle();
    if (!error) inserted = data; else lastErr = error;
  }
  if (!inserted) { logDbError("staff-birth-manual", lastErr); return fail(req, GENERIC, 500); }
  await audit("birth-manual-added", `birth:${inserted.public_code}`,
    { by: staff.name, parentName: f.parent, kind: f.kind,
      birthDate: f.birthDate, tvStatus: row.tv_status });
  return json(req, { ok: true, announcement: birthStaffView(inserted),
    message: showNow ? "Added ✓ Live on TV now - the board picks it up within a minute. No gift card was made."
      : tvYes ? "Added ✓ In Babies TV Waiting - tap Show on TV when ready. No gift card was made."
      : "Added ✓ On the announcement list (not on TV). No gift card was made." });
}
const TV_KIND_GENDER: Record<string, string> = { boy: "Boy", girl: "Girl",
  twins_boys: "Twin Boys", twins_girls: "Twin Girls",
  twins_boy_girl: "Twins Boy and Girl", twins: "Twins" };
// TV board edits (Mike Dec 25 2026): whatever is SHOWING on the TV
// (Dimples list, 3 pages x 9) must be listed in staff and editable if
// there is a mistake. Dimples entries live in the baked TV page, so a
// staff correction is stored as an override in kiosk_audit (no new
// table): latest edit per original names+date wins. The TV board and
// the twice-daily rebuild apply overrides; hidden removes the entry.
const tvNorm = (s: string) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
async function tvBoardEdits() {
  const { data, error } = await db.from("kiosk_audit")
    .select("rate_key,detail,created_at").eq("event", "tv-board-edit")
    .order("created_at", { ascending: false }).limit(500);
  if (error) { logDbError("tv-board-edits", error); return []; }
  const seen = new Set<string>(); const edits: any[] = [];
  for (const r of data ?? []) {
    if (seen.has(r.rate_key)) continue;
    seen.add(r.rate_key);
    const d = r.detail ?? {};
    edits.push({ key: r.rate_key, originalNames: d.originalNames ?? "",
      originalDate: d.originalDate ?? "", names: d.names ?? "",
      gender: d.gender ?? "Girl", date: d.date ?? "",
      hidden: d.hidden === true });
  }
  return edits;
}
const TV_GENDERS = ["Boy", "Girl", "Twin Boys", "Twin Girls",
  "Twins Boy and Girl", "Twins"];
async function staffTvBoardEdit(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const originalNames = clean(b.originalNames, 100);
  const originalDate = clean(b.originalDate, 10);
  const names = clean(b.names, 100);
  const gender = clean(b.gender, 30);
  const date = clean(b.date, 10);
  const hidden = b.hidden === true;
  if (!originalNames || !/^\d{4}-\d{2}-\d{2}$/.test(originalDate))
    return fail(req, "This TV entry is missing its original name/date. Refresh and try again.");
  if (!hidden && !names) return fail(req, "Parents' names are needed (with last name).");
  if (!TV_GENDERS.includes(gender)) return fail(req, "Choose Boy, Girl, or Twins.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date)))
    return fail(req, "Enter the birth date.");
  const key = "tv:" + tvNorm(originalNames) + "|" + originalDate;
  await audit("tv-board-edit", key, { originalNames, originalDate,
    names: names || originalNames, gender, date, hidden, by: staff.name });
  return json(req, { ok: true, message: hidden
    ? "Hidden ✓ Off the TV within a minute."
    : "Saved ✓ The TV board picks it up within a minute." });
}
async function tvBabies(req: Request, b: any, ip: string) {
  // Public read for the TV board: staff-approved (tv_status=on) live
  // parent announcements with TV permission only. Names/kind/date only.
  // Plus staff corrections (edits) for Dimples entries already showing.
  const { data, error } = await db.from("birth_announcements")
    .select("parent_name,kind,birth_date,created_at")
    .eq("mode", "live").eq("tv_permission", true).eq("tv_status", "on")
    .neq("status", "rejected")
    .order("birth_date", { ascending: false }).limit(100);
  if (error) { logDbError("tv-babies", error);
    return json(req, { ok: true, configured: false, babies: [], edits: [] }); }
  return json(req, { ok: true, configured: true,
    babies: (data ?? []).map((r: any) => ({ names: r.parent_name,
      gender: TV_KIND_GENDER[r.kind] ?? "Girl", date: r.birth_date,
      source: "birth" })),
    edits: await tvBoardEdits() });
}
async function staffBirthRedeem(req: Request, b: any, ip: string) {
  // Retired Dec 22 2026 (Mike): BABY gift card is redeemed like a
  // normal gift card in the Lightspeed sale. Old cached staff pages
  // get a clear answer instead of a second redeem step.
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  return fail(req,
    "No redeem step here. BABY code = purchase $100 or more, then enter it like a gift card in the Lightspeed sale.", 410);
}

// ---------- birth announcement (Mike Dec 21 2026) ----------
// Live page gift.mystrollers.com/birth.html sends mode:"live";
// birth-test.html sends mode:"test" (default when mode is missing, so
// old/test callers stay test). Live stores event birth-notify and
// emails staff unmarked; test stores birth-notify-test and emails
// staff marked TEST. No customer text is ever sent from here (welcome
// opt-in is recorded for staff). No baby photo upload (Mike
// Dec 22 2026): TV/WhatsApp names only; any photoBase64 sent by an
// old cached page is ignored, never attached or stored.
async function birthNotify(req: Request, b: any, ip: string) {
  if (await rateLimited(`birth-notify:${ip}`, 10))
    return fail(req, "Too many tries. Please wait a little and try again.", 429);
  const parent = clean(b?.parentName, 100);
  // Who is filling (Mike Dec 22 2026): parent (default, old cached
  // pages) or friend. Friend gets $5 thank-you FRIEND card after staff
  // approve; parents $10/$20 after staff call parents + approve.
  // Friend TV/WhatsApp consent not valid (forced off server-side).
  const submittedBy = b?.submittedBy === "friend" ? "friend" : "parent";
  const isFriend = submittedBy === "friend";
  const friendName = isFriend ? clean(b?.friendName, 100) : "";
  const friendCell = isFriend ? digits(b?.friendCell) : "";
  const cell = digits(b?.parentsCell ?? b?.cell);
  const baby = clean(b?.babyName, 100);
  const kind = clean(b?.kind, 20).toLowerCase();
  const birthDate = clean(b?.birthDate, 10);
  const tvOk = !isFriend && b?.tvPermission === true;
  const textOk = !isFriend && b?.welcomeText === true;
  const parentOk = !isFriend && b?.parentConfirm === true;
  const waOk = !isFriend && b?.whatsappPermission === true;
  const live = b?.mode === "live";
  if (!parent) return fail(req, "Please enter parents' names.");
  if (!isFriend && cell.length !== 10)
    return fail(req, "Please enter a 10-digit cell number.");
  if (isFriend && cell && cell.length !== 10)
    return fail(req, "Parents' cell number must be 10 digits, or leave it blank.");
  if (isFriend && !friendName) return fail(req, "Please enter your name (friend).");
  if (isFriend && friendCell.length !== 10)
    return fail(req, "Please enter your 10-digit cell number (friend).");
  if (!["boy", "girl", "twins", "twins_boys", "twins_girls", "twins_boy_girl"].includes(kind))
    return fail(req, "Please choose Boy, Girl, or Twins (twin boys, twin girls, or twin boy + girl).");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate) || isNaN(Date.parse(birthDate)))
    return fail(req, "Please enter birth date.");
  // Welcome coupon is for the parents only (Mike Dec 22). The test
  // page always sends this; live enforces it once the live page is
  // updated with the checkbox (old live page sends nothing).
  if (!isFriend && b?.submittedBy === "parent" && !parentOk)
    return fail(req, "Please check 'I am the parent' - the welcome gift card is for the parents.");
  const photo = null; // photo upload removed; ignore old-page photoBase64
  const code = "BN-" + Math.random().toString(36).slice(2, 8).toUpperCase();
  const detail = { code, test: !live, mode: live ? "live" : "test", submittedBy,
    friendName, friendCell, parentName: parent, cell, babyName: baby,
    kind, birthDate, tvPermission: tvOk, welcomeText: textOk,
    parentConfirm: parentOk, whatsappPermission: waOk,
    photoAttached: false, submittedAt: new Date().toISOString() };
  // Welcome gift-card queue row (Dec 22). If the migration has not run
  // yet, the announcement still lands in audit + staff email exactly
  // as before; only the staff queue waits for the table.
  let queued = false, duplicateWarning = "";
  {
    const { data: prior } = cell.length === 10
      ? await db.from("birth_announcements")
        .select("public_code,birth_date,kind,status,coupon_code")
        .eq("mode", live ? "live" : "test").eq("cell", cell)
        .order("created_at", { ascending: false }).limit(10)
      : { data: [] as any[] };
    const sameBaby = (prior ?? []).find((r: any) =>
      r.birth_date === birthDate && (r.kind === kind || (birthIsTwins(r.kind) && birthIsTwins(kind))) && r.status === "approved" && r.coupon_code);
    const earlier = (prior ?? []).find((r: any) => r.status === "approved" && r.coupon_code);
    if (sameBaby) duplicateWarning =
      `Same baby already approved (${sameBaby.coupon_code}) - no second gift card.`;
    else if (earlier) duplicateWarning =
      `Same cell got a welcome gift card before (${birthDateLabel(earlier.birth_date)}) - another baby is allowed, staff check.`;
    const queueRow: any = {
      public_code: code, mode: live ? "live" : "test", parent_name: parent,
      cell, baby_name: baby, kind, birth_date: birthDate,
      submitted_by: submittedBy, submitter_name: friendName,
      submitter_cell: friendCell,
      parent_confirm: parentOk, tv_permission: tvOk,
      tv_status: tvOk ? "waiting" : "none",
      whatsapp_permission: waOk, welcome_text: textOk,
      photo_attached: false, status: "pending",
      match_status: live ? "unchecked" : "test",
      duplicate_warning: duplicateWarning,
    };
    let { error: qErr } = await db.from("birth_announcements").insert(queueRow);
    if (qErr) { // pre-babies-tv-migration fallback: drop tv_status, retry
      const { tv_status: _tv, ...noTvRow } = queueRow;
      ({ error: qErr } = await db.from("birth_announcements").insert(noTvRow));
    }
    if (qErr && !isFriend) {
      // Pre-migration fallback for parents only (friend rows must keep
      // submitted_by, so they wait for the migration; email/audit land).
      const { submitted_by: _sb, submitter_name: _sn, submitter_cell: _sc, ...oldRow } = queueRow;
      ({ error: qErr } = await db.from("birth_announcements").insert(oldRow));
    }
    if (qErr) logDbError("birth-welcome-queue", qErr); else queued = true;
  }
  const { error } = await db.from("kiosk_audit")
    .insert({ event: live ? "birth-notify" : "birth-notify-test", rate_key: `birth-notify:${ip}`, detail });
  if (error) { logDbError("birth-notify-store", error); return fail(req, GENERIC, 500); }
  let emailed = false;
  if (RESEND_API_KEY && GIFT_NOTIFY_EMAILS.length) {
    const rows: [string, string][] = [
      [live ? "Submission" : "TEST submission", code],
      ...(isFriend ? [["FRIEND POSTED", `${friendName} · friend cell ${friendCell} - friend gets $5 thank-you after staff approve; call parents to confirm, then approve parents $10/$20; call parents before TV / WhatsApp posting`] as [string, string]] : []),
      ["Parents", parent], [isFriend ? "Parents cell" : "Cell", cell || "Not given"],
      ["Baby", baby || "Not given yet"], ["Boy/Girl/Twins", birthKindLabel(kind)], ["Birth date", birthDateLabel(birthDate)],
      ["Babies TV board", isFriend ? "NOT VALID (friend) - call parents first" : tvOk ? "YES - WAITING in staff boxes Babies TV (staff tap Show on TV)" : "No"],
      ["I am the parent", isFriend ? "NO - friend posted" : parentOk ? "YES" : "Not checked"],
      ["WhatsApp Channel post", isFriend ? "NOT VALID (friend) - call parents first" : waOk ? "YES - may post announcement (no phone number)" : "No"],
      ["Welcome gift card", isFriend
        ? `Friend $5 FRIEND gift card after staff approve friend + parents ${money(birthCouponCents(kind))} BABY gift card after staff call parents and approve parents, purchase $100+, good 60 days from approval`
        : `${money(birthCouponCents(kind))} BABY gift card after staff approval, purchase $100+, good 60 days from approval` +
        (duplicateWarning ? ` | WARNING: ${duplicateWarning}` : "")],
      ["Welcome text opt-in", isFriend ? "No" : textOk ? (live ? "YES - staff: text congratulations + welcome gift (no automatic text sent)" : "YES (do not text yet - test)") : "No"],
    ];
    emailed = await sendResend({ from: GIFT_EMAIL_FROM, to: GIFT_NOTIFY_EMAILS,
      subject: `${live ? "" : "TEST - "}${isFriend ? "FRIEND POSTED - " : ""}Birth announcement: ${baby || "Not given yet"} (${kind}) - ${code}`,
      text: [live ? "New birth announcement from gift.mystrollers.com/birth.html." : "TEST birth announcement - not live, do not text customer.", "",
        ...rows.map(([k, v]) => `${k}: ${v}`)].join("\n"),
      html: `<h2>${live ? "" : "TEST - "}Birth announcement</h2><p>${live ? "Live page submission. No automatic text was sent to the customer." : "Test page only. Do not text the customer yet."}</p><table>` +
        rows.map(([k, v]) => `<tr><td><b>${escHtml(k)}</b></td><td>${escHtml(v)}</td></tr>`).join("") +
        `</table>`,
});
  }
  return json(req, { ok: true, code, stored: true, staffEmailed: emailed, submittedBy,
    queued, welcomeGiftCard: money(birthCouponCents(kind)),
    welcomeCoupon: money(birthCouponCents(kind)),
    friendGiftCard: isFriend ? money(FRIEND_GIFT_CENTS) : null,
    test: !live, mode: live ? "live" : "test", customerTextSent: false });
}

// ===== BEGIN own-texting backend (Dec 22 2026) =====
// Baby Central own texting — backend module for gift-money.ts.
// INTEGRATED into publish-staging gift-money.ts Dec 22 2026 evening.
// Telnyx test number +1-929-733-0229, messaging profile Baby Central
// 4001a29f-9f4c-4583-985d-d9c73d859789, A2P brand/campaign PENDING.
// Defaults stay test mode until secrets + TEXTING_MODE=live are set.
// Paste into gift-money.ts (single-file Edge
// Function) OR import if the function is ever split. It reuses the
// EXISTING staff login: every staff-text-* action calls staffAuth(b)
// from gift-money.ts — same username/password, same 6-hour session,
// same bc_gift_staff_session_v1 browser key. No new login.
//
// SAFETY GATES (all must pass for a REAL send):
//   TEXTING_MODE=live  AND  TEXTING_PROVIDER=telnyx|twilio
//   AND TEXTING_FROM_NUMBER set  AND provider key set.
// Default = test mode: sends are simulated, logged, never delivered.
// SWAP NUMBER LATER: change TEXTING_FROM_NUMBER env only. Threads are
// keyed by customer phone; each message stores its from_number.
// Gift texts: staff tap-to-send by default (TEXTING_GIFT_AUTO=false).
// MMS photos (Mike Dec 22 2026): staff attach JPEG/PNG/GIF/WebP in
// the inbox (downscaled client-side, <=950 KB total, empty caption
// OK); inbound photos are downloaded to the PRIVATE Supabase bucket
// text-media at once (carrier media URLs expire) and shown to staff
// via short signed URLs. Outbound carrier fetch uses a 7-day signed
// URL. Same live gates: test mode simulates, nothing real sends.
// Needs sql/texting-mms-migration.sql (media column + bucket) run
// before photo sends; plain SMS keeps working without it (fallback).
// No cron/auto-send in v1, so Shabbat/holiday blackout cannot be hit
// by the system itself; staff simply do not tap then.
//
// Env (Supabase Edge Function secrets — NAMES only, never in code):
//   TEXTING_MODE=test|live            (default test)
//   TEXTING_PROVIDER=test|telnyx|twilio (default test)
//   TEXTING_FROM_NUMBER=+1XXXXXXXXXX  (test number now, store later)
//   TEXTING_GIFT_AUTO=false
//   TELNYX_API_KEY, TELNYX_MESSAGING_PROFILE_ID, TELNYX_PUBLIC_KEY
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN (already named in gift-money)
// Webhooks (set in carrier portal after signup):
//   POST {apiBase}?action=text-webhook&provider=telnyx
//   POST {apiBase}?action=text-webhook&provider=twilio
// Actions: staff-text-inbox | staff-text-thread | staff-text-send |
//   staff-text-read | staff-text-assign | staff-text-contact |
//   staff-text-gift-queue | staff-text-queue-send |
//   staff-text-special-list | staff-text-special-save |
//   staff-text-special-send | staff-text-optouts | text-webhook

// ---- pure logic (mirror of texting-core.mjs; keep in sync) ----
const txDigits = (s: any) => String(s ?? "").replace(/\D/g, "");
function txNormPhone(s: any): { ten: string; e164: string } | null {
  let d = txDigits(s);
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  if (d.length !== 10 || /^[01]/.test(d)) return null;
  return { ten: d, e164: "+1" + d };
}
const TX_STOP = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]);
const TX_START = new Set(["START", "UNSTOP", "YES"]);
function txKeyword(body: string): string | null {
  const w = String(body ?? "").trim().toUpperCase().replace(/[^A-Z]/g, "");
  if (TX_STOP.has(w)) return "stop";
  if (TX_START.has(w)) return "start";
  if (w === "HELP" || w === "INFO") return "help";
  return null;
}
const TX_HELP = "Baby Central: For help call/text 718-372-2229. Msg&data rates may apply. Reply STOP to end.";
const txBody = (s: any) => String(s ?? "").replace(/\r\n/g, "\n").trim().slice(0, 1000);
const TX_STOP_REPLY = "Baby Central: You are unsubscribed and will not receive more texts. Reply START to rejoin.";
function txSegments(body: string): number {
  const s = String(body ?? "");
  if (!s) return 0;
  const gsm = /^[\x20-\x7E\n\r€£¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,\-.\/:;<=>?¡ÄÖÑÜ§¿äöñüà]*$/.test(s);
  return gsm ? (s.length <= 160 ? 1 : Math.ceil(s.length / 153))
             : (s.length <= 70 ? 1 : Math.ceil(s.length / 67));
}
const TX_MMS_MAX_FILES = 4;
const TX_MMS_MAX_TOTAL = 950 * 1024; // carrier MMS cap is ~1 MB total
const TX_MMS_TYPES: Record<string, string> = { "image/jpeg": "jpg",
  "image/png": "png", "image/gif": "gif", "image/webp": "webp" };
const TX_MEDIA_BUCKET = "text-media";
function txSniffImage(b: Uint8Array): string | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}
// Staff upload: [{name, contentType, dataBase64}] -> decoded items or error.
function txDecodeMedia(input: any): { items?: any[]; error?: string } {
  const list = Array.isArray(input) ? input : [];
  if (!list.length) return { items: [] };
  if (list.length > TX_MMS_MAX_FILES)
    return { error: `Too many photos (${TX_MMS_MAX_FILES} max).` };
  const items: any[] = []; let total = 0;
  for (const m of list) {
    const b64 = String(m?.dataBase64 ?? "").replace(/^data:[^;]+;base64,/, "");
    if (!b64 || b64.length > 1400000) return { error: "That photo is too big to text." };
    let bytes: Uint8Array;
    try { bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); }
    catch { return { error: "That photo could not be read." }; }
    const type = txSniffImage(bytes);
    if (!type) return { error: "Only JPEG, PNG, GIF or WebP photos can be texted." };
    total += bytes.length;
    if (total > TX_MMS_MAX_TOTAL)
      return { error: "Photos are too big together (950 KB max for a text)." };
    items.push({ bytes, contentType: type, size: bytes.length,
      name: clean(m?.name, 80) || `photo.${TX_MMS_TYPES[type]}` });
  }
  return { items };
}
function txConfig() {
  const provider = (env("TEXTING_PROVIDER") || "test").toLowerCase();
  const mode = (env("TEXTING_MODE") || "test").toLowerCase();
  const from = txNormPhone(env("TEXTING_FROM_NUMBER") || env("TWILIO_FROM_NUMBER"));
  const hasKey = provider === "telnyx" ? !!env("TELNYX_API_KEY")
    : provider === "twilio" ? !!(env("TWILIO_ACCOUNT_SID") && env("TWILIO_AUTH_TOKEN")) : false;
  const live = mode === "live" && (provider === "telnyx" || provider === "twilio") && !!from && hasKey;
  return { provider, mode, fromNumber: from?.e164 ?? null, hasKey, live, mms: true,
    giftAuto: env("TEXTING_GIFT_AUTO").toLowerCase() === "true",
    reason: live ? "live" : mode !== "live" ? "test mode (TEXTING_MODE not live)"
      : !from ? "TEXTING_FROM_NUMBER not set" : !hasKey ? `${provider} key not set`
      : "provider not telnyx/twilio" };
}

// ---- contact + message helpers (db = supabase service client) ----
async function txContact(phoneTen: string, name?: string) {
  const { data } = await db.from("text_contacts").select("*")
    .eq("phone", phoneTen).maybeSingle();
  if (data) {
    if (name && !data.name)
      await db.from("text_contacts").update({ name, updated_at: new Date().toISOString() })
        .eq("id", data.id);
    return data;
  }
  const { data: made, error } = await db.from("text_contacts")
    .insert({ phone: phoneTen, name: name || null }).select("*").maybeSingle();
  if (error) { logDbError("text-contact", error); return null; }
  return made;
}
async function txLog(kind: string, phone: string | null, detail: any) {
  await db.from("text_events").insert({ kind, phone, detail: detail ?? {} });
}
function txBlockReason(contact: any, body: string, mediaCount = 0): string | null {
  if (!contact || !txNormPhone(contact.phone)) return "no valid cell number";
  if (contact.opt_out) return "customer texted STOP (opted out)";
  if (contact.dont_inform) return "marked Don't inform";
  if (!String(body ?? "").trim() && !mediaCount) return "empty message";
  if (String(body).length > 1000) return "message too long (1000 max)";
  return null;
}

// ---- MMS photo storage (private bucket; signed URLs only) ----
async function txStorePhoto(dir: string, phoneTen: string, item: any) {
  const ext = TX_MMS_TYPES[item.contentType] ?? "jpg";
  const path = `${dir}/${phoneTen}/${crypto.randomUUID()}.${ext}`;
  const { error } = await db.storage.from(TX_MEDIA_BUCKET)
    .upload(path, item.bytes, { contentType: item.contentType, upsert: false });
  if (error) { logDbError("text-media-upload", error); return null; }
  return { bucket: TX_MEDIA_BUCKET, path, contentType: item.contentType,
    size: item.size, name: item.name ?? `photo.${ext}` };
}
async function txSignedUrl(path: string, seconds: number): Promise<string | null> {
  const { data, error } = await db.storage.from(TX_MEDIA_BUCKET)
    .createSignedUrl(path, seconds);
  if (error) { logDbError("text-media-sign", error); return null; }
  return data?.signedUrl ?? null;
}
// Thread view: swap stored paths for 1-hour signed URLs (staff only).
async function txPresentMessages(rows: any[]) {
  for (const m of rows ?? []) {
    if (!Array.isArray(m.media) || !m.media.length) continue;
    m.media = await Promise.all(m.media.map(async (x: any) => ({
      contentType: x.contentType ?? null, size: x.size ?? null,
      name: x.name ?? "photo",
      url: x.path ? await txSignedUrl(x.path, 3600) : (x.remoteUrl ?? null) })));
  }
  return rows;
}
// Inbound: carrier media URLs expire, so copy photos into our bucket
// right away. Non-photos / failed copies keep the remote link only.
async function txFetchInboundMedia(media: any[], phoneTen: string) {
  const out: any[] = [];
  for (const m of (media ?? []).slice(0, TX_MMS_MAX_FILES)) {
    const fallback = { contentType: m.contentType || null, size: m.size ?? null,
      name: "photo", remoteUrl: m.url };
    if (!TX_MMS_TYPES[m.contentType]) { out.push(fallback); continue; }
    try {
      const r = await fetchTimeout(m.url, {}, 20000);
      if (!r.ok) throw new Error(`media ${r.status}`);
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (!bytes.length || bytes.length > 5 * 1024 * 1024) throw new Error("media size");
      const type = txSniffImage(bytes) ?? m.contentType;
      const stored = await txStorePhoto("in", phoneTen,
        { bytes, contentType: type, size: bytes.length, name: `photo.${TX_MMS_TYPES[type]}` });
      out.push(stored ?? fallback);
    } catch (e) {
      await txLog("webhook", phoneTen, { mediaCopyFailed: String(e).slice(0, 120) });
      out.push(fallback);
    }
  }
  return out;
}
// Insert a message; if the MMS migration has not run yet, plain SMS
// still records (retry without media columns) instead of breaking.
async function txInsertMessage(row: any) {
  let r = await db.from("text_messages").insert(row).select("id").maybeSingle();
  if (r.error && /media|message_type/.test(String(r.error.message ?? ""))) {
    const { media, message_type, ...rest } = row;
    r = await db.from("text_messages").insert(rest).select("id").maybeSingle();
  }
  return r;
}

// ---- carrier adapter: the ONLY fetch that can send a real text ----
async function txCarrierSend(toTen: string, body: string, mediaUrls: string[] = []):
  Promise<{ ok: boolean; provider: string; providerId?: string; simulated: boolean; error?: string }> {
  const cfg = txConfig();
  if (!cfg.live)
    return { ok: true, provider: "test", simulated: true,
      providerId: `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` };
  try {
    if (cfg.provider === "telnyx") {
      const payload: any = { from: cfg.fromNumber, to: "+1" + toTen,
        type: mediaUrls.length ? "MMS" : "SMS" };
      if (String(body ?? "").trim()) payload.text = body; // optional on MMS
      if (mediaUrls.length) payload.media_urls = mediaUrls;
      if (env("TELNYX_MESSAGING_PROFILE_ID"))
        payload.messaging_profile_id = env("TELNYX_MESSAGING_PROFILE_ID");
      const r = await fetchTimeout("https://api.telnyx.com/v2/messages", {
        method: "POST",
        headers: { Authorization: `Bearer ${env("TELNYX_API_KEY")}`,
          "Content-Type": "application/json" },
        body: JSON.stringify(payload) });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`telnyx ${r.status} ${clean(out?.errors?.[0]?.detail, 120)}`);
      return { ok: true, provider: "telnyx", simulated: false, providerId: clean(out?.data?.id, 80) };
    }
    const sid = env("TWILIO_ACCOUNT_SID");
    const r = await fetchTimeout(
      `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: "POST",
        headers: { Authorization: "Basic " + btoa(`${sid}:${env("TWILIO_AUTH_TOKEN")}`),
          "Content-Type": "application/x-www-form-urlencoded" },
        body: (() => { const f = new URLSearchParams({ To: "+1" + toTen, From: cfg.fromNumber! });
          if (String(body ?? "").trim()) f.set("Body", body);
          for (const u of mediaUrls) f.append("MediaUrl", u); return f; })() });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`twilio ${r.status} ${clean(out?.message, 120)}`);
    return { ok: true, provider: "twilio", simulated: false, providerId: clean(out?.sid, 80) };
  } catch (e) {
    return { ok: false, provider: cfg.provider, simulated: false,
      error: String(e).slice(0, 200) };
  }
}

// Send + record. Blocked (STOP / Don't inform) never reaches carrier,
// not even in test mode, so staff see the real rule working.
async function txSend(opts: { phone: string; name?: string; body: string;
  source: string; sourceRef?: string; staffName?: string; media?: any[] }) {
  const p = txNormPhone(opts.phone);
  if (!p) return { ok: false, blocked: "no valid cell number" };
  const contact = await txContact(p.ten, opts.name);
  const mediaItems = opts.media ?? [];
  const blocked = txBlockReason(contact, opts.body, mediaItems.length);
  const cfg = txConfig();
  if (blocked) {
    await txInsertMessage({ contact_id: contact?.id ?? null,
      phone: p.ten, direction: "out", body: opts.body, from_number: cfg.fromNumber,
      provider: cfg.provider, status: "blocked", source: opts.source,
      source_ref: opts.sourceRef ?? null, staff_name: opts.staffName ?? null,
      message_type: mediaItems.length ? "MMS" : "SMS", media: [],
      segments: txSegments(opts.body), error: blocked });
    await txLog("blocked", p.ten, { reason: blocked, source: opts.source });
    return { ok: false, blocked };
  }
  // Photos go to the private bucket first; the carrier fetches them
  // via 7-day signed URLs. Test mode stores + simulates the same way.
  const storedMedia: any[] = []; const mediaUrls: string[] = [];
  for (const item of mediaItems) {
    const stored = await txStorePhoto("out", p.ten, item);
    if (!stored) return { ok: false,
      error: "Photo storage is not set up yet (run the MMS migration)." };
    const url = await txSignedUrl(stored.path, 7 * 24 * 3600);
    if (!url) return { ok: false, error: "Photo link could not be made. Try again." };
    storedMedia.push(stored); mediaUrls.push(url);
  }
  const sent = await txCarrierSend(p.ten, opts.body, mediaUrls);
  const status = !sent.ok ? "failed" : sent.simulated ? "simulated" : "sent";
  const { data: msg } = await txInsertMessage({
    contact_id: contact?.id ?? null, phone: p.ten, direction: "out",
    body: opts.body, from_number: cfg.fromNumber, provider: sent.provider,
    provider_id: sent.providerId ?? null, status, source: opts.source,
    source_ref: opts.sourceRef ?? null, staff_name: opts.staffName ?? null,
    message_type: storedMedia.length ? "MMS" : "SMS", media: storedMedia,
    segments: storedMedia.length ? 1 : txSegments(opts.body),
    error: sent.error ?? null });
  await db.from("text_contacts").update({
    last_message_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("phone", p.ten);
  await txLog("send", p.ten, { status, provider: sent.provider, source: opts.source,
    media: storedMedia.length });
  return { ok: sent.ok, simulated: sent.simulated, status,
    messageType: storedMedia.length ? "MMS" : "SMS",
    messageId: msg?.id ?? null, error: sent.error ?? null };
}

// ---- gift queue integration ----
// Sync waiting gift recipient texts (fulfilled + manual_pending, the
// same set staff Text waiting shows) into text_queue. Idempotent.
async function txSyncGiftQueue() {
  const { data, error } = await db.from("gift_money_orders")
    .select("public_code,recipient_name,recipient_phone,from_name,message,amount_cents,payment_method")
    .eq("text_status", "manual_pending").eq("status", "fulfilled")
    .is("archived_at", null).order("created_at", { ascending: true }).limit(100);
  if (error) { logDbError("text-gift-sync", error); return 0; }
  let added = 0;
  for (const o of data ?? []) {
    const p = txNormPhone(o.recipient_phone);
    if (!p) continue;
    const { error: insErr } = await db.from("text_queue").insert({
      dedupe_key: `gift:${o.public_code}`, kind: "gift", phone: p.ten,
      customer_name: o.recipient_name, body: recipientText(o) });
    if (!insErr) added++;
  }
  return added;
}
// After a gift queue send succeeds, close the loop on the gift order
// exactly like staff Mark text sent does (conditional, no double-mark).
async function txMarkGiftTextSent(code: string, simulated: boolean) {
  if (simulated) return; // test mode must NOT clear the real staff queue
  const now = new Date().toISOString();
  const { data: order } = await db.from("gift_money_orders")
    .select("error").eq("public_code", code).maybeSingle();
  await db.from("gift_money_orders").update({ text_status: "sent",
    text_provider: "own-texting", text_sent_at: now,
    error: stripTextWaitingError(order?.error), updated_at: now })
    .eq("public_code", code).eq("text_status", "manual_pending");
}

// ---- staff actions (same staffAuth session as gift staff page) ----
async function staffText(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Please log in again.", 403);
  const cfg = txConfig();
  const head = { testMode: !cfg.live, provider: cfg.provider, mms: true,
    fromNumber: cfg.fromNumber, configReason: cfg.reason };
  switch (b.action) {
    case "staff-text-inbox": {
      const { data } = await db.from("text_contacts").select("*")
        .order("last_message_at", { ascending: false, nullsFirst: false }).limit(200);
      return json(req, { ok: true, ...head, contacts: data ?? [] });
    }
    case "staff-text-thread": {
      const p = txNormPhone(b.phone);
      if (!p) return fail(req, "Enter a 10-digit cell number.", 400);
      const contact = await txContact(p.ten, clean(b.name, 80) || undefined);
      const { data } = await db.from("text_messages").select("*")
        .eq("phone", p.ten).order("created_at", { ascending: true }).limit(500);
      return json(req, { ok: true, ...head, contact,
        messages: await txPresentMessages(data ?? []) });
    }
    case "staff-text-send": {
      const dec = txDecodeMedia(b.media);
      if (dec.error) return json(req, { ok: false, ...head, error: dec.error });
      const r = await txSend({ phone: b.phone, name: clean(b.name, 80),
        body: txBody(b.body), source: "manual", staffName: staff.name,
        media: dec.items });
      return json(req, { ok: r.ok, ...head, ...r });
    }
    case "staff-text-read": {
      const p = txNormPhone(b.phone);
      if (p) await db.from("text_contacts").update({ unread_count: 0 }).eq("phone", p.ten);
      return json(req, { ok: true });
    }
    case "staff-text-assign": {
      const p = txNormPhone(b.phone);
      if (!p) return fail(req, "Enter a 10-digit cell number.", 400);
      await txContact(p.ten);
      await db.from("text_contacts").update({
        assigned_to: clean(b.assignedTo, 60) || null,
        tags: Array.isArray(b.tags) ? b.tags.map((t: any) => clean(t, 30)).filter(Boolean).slice(0, 10) : undefined,
        updated_at: new Date().toISOString() }).eq("phone", p.ten);
      return json(req, { ok: true });
    }
    case "staff-text-contact": { // name / Don't inform / manual opt-out fix (admin)
      const p = txNormPhone(b.phone);
      if (!p) return fail(req, "Enter a 10-digit cell number.", 400);
      await txContact(p.ten);
      const upd: any = { updated_at: new Date().toISOString() };
      if (b.name !== undefined) upd.name = clean(b.name, 80) || null;
      if (b.dontInform !== undefined) upd.dont_inform = !!b.dontInform;
      if (b.optOut !== undefined) {
        if (staff.role !== "admin") return fail(req, "Only an admin can change opt-out.", 403);
        upd.opt_out = !!b.optOut;
        upd.opt_out_at = b.optOut ? new Date().toISOString() : null;
      }
      await db.from("text_contacts").update(upd).eq("phone", p.ten);
      await txLog("config", p.ten, { by: staff.name, upd });
      return json(req, { ok: true });
    }
    case "staff-text-gift-queue": {
      await txSyncGiftQueue();
      const { data } = await db.from("text_queue").select("*")
        .eq("kind", "gift").eq("status", "waiting")
        .order("created_at", { ascending: true }).limit(100);
      return json(req, { ok: true, ...head, queue: data ?? [] });
    }
    case "staff-text-queue-send": {
      const { data: q } = await db.from("text_queue").select("*")
        .eq("id", clean(b.queueId, 60)).maybeSingle();
      if (!q || q.status !== "waiting")
        return json(req, { ok: false, error: "That text is no longer waiting." });
      const r = await txSend({ phone: q.phone, name: q.customer_name, body: q.body,
        source: q.kind, sourceRef: q.dedupe_key, staffName: staff.name });
      const status = r.blocked ? "blocked" : !r.ok ? "failed"
        : r.simulated ? "simulated" : "sent";
      // Simulated stays 'waiting' in spirit: keep row waiting so the
      // real send still happens after go-live; record the test tap.
      await db.from("text_queue").update({
        status: status === "simulated" ? "waiting" : status,
        block_reason: r.blocked ?? r.error ?? null,
        message_id: r.messageId ?? null, sent_by: staff.name,
        sent_at: status === "sent" ? new Date().toISOString() : null,
        updated_at: new Date().toISOString() }).eq("id", q.id);
      if (q.kind === "gift" && r.ok)
        await txMarkGiftTextSent(q.dedupe_key.replace(/^gift:/, ""), !!r.simulated);
      return json(req, { ok: r.ok, ...head, ...r, queueStatus: status });
    }
    case "staff-text-special-list": {
      const { data } = await db.from("text_special_orders").select("*")
        .neq("status", "cancelled").order("created_at", { ascending: false }).limit(200);
      const phones = [...new Set((data ?? []).map((r: any) => r.phone).filter(Boolean))];
      const { data: contacts } = phones.length
        ? await db.from("text_contacts").select("phone,opt_out").in("phone", phones)
        : { data: [] };
      const opted = new Set((contacts ?? []).filter((c: any) => c.opt_out).map((c: any) => c.phone));
      const rows = (data ?? []).map((r: any) => ({ ...r, opt_out: opted.has(r.phone) }));
      return json(req, { ok: true, ...head, special: rows,
        ready: rows.filter((r: any) => r.status === "ready" && !r.contacted_at &&
          !r.dont_inform && !r.opt_out && txNormPhone(r.phone ?? "")) });
    }
    case "staff-text-special-save": {
      const p = b.phone ? txNormPhone(b.phone) : null;
      const row: any = { customer_name: clean(b.customerName, 80),
        phone: p?.ten ?? null, item_name: clean(b.itemName, 160),
        po_number: clean(b.poNumber, 30) || null,
        status: ["waiting", "ready", "contacted", "picked_up", "cancelled"].includes(b.status)
          ? b.status : "waiting",
        dont_inform: !!b.dontInform, updated_at: new Date().toISOString() };
      if (!row.customer_name || !row.item_name)
        return fail(req, "Enter customer name and item.", 400);
      if (row.status === "ready") row.ready_at = new Date().toISOString();
      if (b.id) {
        await db.from("text_special_orders").update(row).eq("id", clean(b.id, 60));
        return json(req, { ok: true, id: b.id });
      }
      const { data, error } = await db.from("text_special_orders")
        .insert({ ...row, created_by: staff.name }).select("id").maybeSingle();
      if (error) { logDbError("text-special-save", error); return fail(req, GENERIC, 500); }
      return json(req, { ok: true, id: data?.id });
    }
    case "staff-text-special-send": {
      const { data: r } = await db.from("text_special_orders").select("*")
        .eq("id", clean(b.id, 60)).maybeSingle();
      if (!r) return json(req, { ok: false, error: "Special order not found." });
      if (r.dont_inform) return json(req, { ok: false, blocked: "marked Don't inform" });
      const first = String(r.customer_name ?? "").split(" ")[0] || "there";
      const body = txBody(b.body) ||
        `Hi ${first}, this is Baby Central. Your special order is ready for pickup: ` +
        `${r.item_name}. We are at 2436 McDonald Ave, Brooklyn. Questions? Call 718-372-2229.`;
      const sent = await txSend({ phone: r.phone, name: r.customer_name, body,
        source: "special", sourceRef: r.id, staffName: staff.name });
      if (sent.ok && !sent.simulated)
        await db.from("text_special_orders").update({ status: "contacted",
          contacted_at: new Date().toISOString(), contacted_by: staff.name,
          updated_at: new Date().toISOString() }).eq("id", r.id);
      return json(req, { ok: sent.ok, ...head, ...sent });
    }
    case "staff-text-optouts": {
      const { data } = await db.from("text_contacts").select("*")
        .eq("opt_out", true).order("opt_out_at", { ascending: false }).limit(200);
      return json(req, { ok: true, ...head, optouts: data ?? [] });
    }
    default: return fail(req, GENERIC, 400);
  }
}


// Telnyx webhook signature: Ed25519 over `${timestamp}|${rawBody}`,
// headers telnyx-signature-ed25519 + telnyx-timestamp, public key is
// base64 raw 32 bytes in TELNYX_PUBLIC_KEY (Telnyx portal > API Keys).
// Returns true/false when a key is configured, null when not set yet.
async function txVerifyTelnyx(req: Request, rawBody: string): Promise<boolean | null> {
  const pub = env("TELNYX_PUBLIC_KEY").replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, "");
  if (!pub) return null;
  try {
    const sig = req.headers.get("telnyx-signature-ed25519") ?? "";
    const ts = req.headers.get("telnyx-timestamp") ?? "";
    if (!sig || !ts) return false;
    const tsNum = Number(ts);
    if (Number.isFinite(tsNum) && Math.abs(Date.now() / 1000 - tsNum) > 300) return false;
    const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("raw", b64(pub), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, b64(sig),
      new TextEncoder().encode(`${ts}|${rawBody}`));
  } catch { return false; }
}

// ---- inbound webhook (carrier -> us). Signature checked when the
// carrier key is configured; unsigned/test posts are logged + refused
// in live mode. STOP/START/HELP handled here, idempotent by provider_id.
async function txWebhook(req: Request, url: URL) {
  const provider = (url.searchParams.get("provider") || "").toLowerCase();
  const cfg = txConfig();
  let parsed: any = null;
  if (provider === "telnyx") {
    const rawBody = await req.text().catch(() => "");
    const verified = await txVerifyTelnyx(req, rawBody);
    if (verified === false) {
      await txLog("webhook", null, { provider, refused: "bad signature" });
      return new Response("bad signature", { status: 401 });
    }
    if (cfg.live && verified === null) {
      await txLog("webhook", null, { provider, refused: "no TELNYX_PUBLIC_KEY" });
      return new Response("not configured", { status: 503 });
    }
    let j: any = null;
    try { j = JSON.parse(rawBody); } catch { /* logged below as empty */ }
    const p = j?.data?.payload ?? {};
    parsed = { providerId: p.id ?? j?.data?.id ?? null,
      eventType: j?.data?.event_type ?? "",
      direction: String(p.direction ?? "").startsWith("in") ? "in" : "out",
      fromTen: txNormPhone(p.from?.phone_number ?? "")?.ten ?? null,
      toTen: txNormPhone(p.to?.[0]?.phone_number ?? "")?.ten ?? null,
      body: p.text ?? "", status: p.to?.[0]?.status ?? null,
      media: (Array.isArray(p.media) ? p.media : []).slice(0, 10).map((m: any) => ({
        url: m?.url ?? "", contentType: String(m?.content_type ?? "").toLowerCase(),
        size: Number(m?.size) || null })).filter((m: any) => m.url) };
  } else if (provider === "twilio") {
    const form = new URLSearchParams(await req.text().catch(() => ""));
    // Twilio HMAC-SHA1 signature verified at deploy with auth token;
    // staging refuses live inbound without the token configured.
    if (cfg.live && !env("TWILIO_AUTH_TOKEN")) {
      await txLog("webhook", null, { provider, refused: "no TWILIO_AUTH_TOKEN" });
      return new Response("not configured", { status: 503 });
    }
    const twMedia: any[] = [];
    const nMedia = Math.min(10, Number(form.get("NumMedia")) || 0);
    for (let i = 0; i < nMedia; i++)
      if (form.get(`MediaUrl${i}`)) twMedia.push({ url: form.get(`MediaUrl${i}`),
        contentType: String(form.get(`MediaContentType${i}`) ?? "").toLowerCase(),
        size: null });
    parsed = { providerId: form.get("MessageSid") || form.get("SmsSid"),
      eventType: form.get("MessageStatus") ? "status" : "inbound",
      direction: "in", fromTen: txNormPhone(form.get("From") ?? "")?.ten ?? null,
      toTen: txNormPhone(form.get("To") ?? "")?.ten ?? null,
      body: form.get("Body") ?? "", status: form.get("MessageStatus"),
      media: twMedia };
  } else return new Response("unknown provider", { status: 400 });

  // Delivery-status callback: update the outbound row, nothing else.
  if (parsed.direction === "out" || parsed.eventType === "status" ||
      /finalized|delivered|failed/.test(parsed.eventType)) {
    if (parsed.providerId && parsed.status)
      await db.from("text_messages").update({
        status: /deliv/.test(parsed.status) ? "delivered"
          : /fail|undeliv/.test(parsed.status) ? "failed" : "sent" })
        .eq("provider", provider).eq("provider_id", parsed.providerId);
    return new Response("ok", { status: 200 });
  }
  if (!parsed.fromTen) return new Response("ok", { status: 200 });
  const contact = await txContact(parsed.fromTen);
  // Duplicate webhook: do not re-download photos or double-count unread.
  if (parsed.providerId) {
    const { data: dupe } = await db.from("text_messages").select("id")
      .eq("provider", provider).eq("provider_id", parsed.providerId).maybeSingle();
    if (dupe) return new Response("ok", { status: 200 });
  }
  const inboundMedia = (parsed.media ?? []).length
    ? await txFetchInboundMedia(parsed.media, parsed.fromTen) : [];
  const { error: insErr } = await txInsertMessage({
    contact_id: contact?.id ?? null, phone: parsed.fromTen, direction: "in",
    body: txBody(parsed.body), from_number: cfg.fromNumber,
    provider, provider_id: parsed.providerId, status: "received",
    source: "manual", message_type: inboundMedia.length ? "MMS" : "SMS",
    media: inboundMedia,
    segments: inboundMedia.length ? 1 : txSegments(parsed.body) });
  if (insErr) return new Response("ok", { status: 200 }); // duplicate webhook
  await db.from("text_contacts").update({
    unread_count: (contact?.unread_count ?? 0) + 1,
    last_message_at: new Date().toISOString(),
    updated_at: new Date().toISOString() }).eq("phone", parsed.fromTen);

  const kw = txKeyword(parsed.body);
  if (kw === "stop") {
    await db.from("text_contacts").update({ opt_out: true,
      opt_out_at: new Date().toISOString() }).eq("phone", parsed.fromTen);
    await txLog("opt-out", parsed.fromTen, { provider });
    // No reply from us: carrier/A2P campaign sends the STOP confirmation,
    // and our own send gate now blocks this number (TX_STOP_REPLY is the
    // campaign wording to register with the carrier).
  } else if (kw === "start") {
    await db.from("text_contacts").update({ opt_out: false, opt_out_at: null })
      .eq("phone", parsed.fromTen);
    await txLog("opt-in", parsed.fromTen, { provider });
  } else if (kw === "help") {
    await txLog("help", parsed.fromTen, { provider });
    if (!contact?.opt_out)
      await txSend({ phone: parsed.fromTen, body: TX_HELP, source: "keyword" }).catch(() => {});
  }
  return new Response("ok", { status: 200 });
}
// ===== END own-texting backend =====


// ---------- Price Match (Mike Dec 23 2026) ----------
// Customer submits from gift.mystrollers.com/price-match.html (linked
// under the price on product pages). Staff get an email at
// GIFT_NOTIFY_EMAILS (orders1@mystrollers.com) and the customer gets a
// confirmation email. Staff approve/decline in the staff boxes Price
// Match box; decline needs 1 of 13 reasons. Customer is emailed the
// result: approve = AUTOMATED item-only discount: a Lightspeed eCom
// discount code PM-XXXXXX for the difference (our - matched), locked
// to this product only, 1 use, good 7 days (Dec 24 2026; replaced
// the gift-card PM code that worked on anything),
// decline = the plain-words reason. Table: sql/price-match-migration.sql
const PM_DECLINE_REASONS = [
  "It is a different model.",
  "It is a different color or size.",
  "It is out of stock at the other store.",
  "The other store is not an authorized dealer for this brand.",
  "That price is from a marketplace or third-party seller, not the store itself.",
  "That price is for clearance, open-box, or a floor sample.",
  "That price needs a coupon or promo code.",
  "That is a members-only or loyalty price.",
  "With shipping added, their total is not lower than ours.",
  "That sale already ended.",
  "That is a bundle or free-gift deal, not the same offer.",
  "We could not verify it — the link or photo was unclear. Please send it again.",
  "We are out of stock.",
];
const pmCode = (prefix: string) => {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const buf = new Uint8Array(6); crypto.getRandomValues(buf);
  return prefix + [...buf].map((n) => chars[n % chars.length]).join("");
};
const pmCents = (v: unknown) => {
  const n = Number(String(v ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
};
const pmView = (r: any) => ({
  id: r.id, code: r.public_code, status: r.status,
  customerName: r.customer_name, customerCell: r.customer_cell,
  customerEmail: r.customer_email, product: r.product_name, variant: r.product_variant,
  productUrl: r.product_url, ourPrice: money(r.our_price_cents),
  theirPrice: money(r.their_price_cents), theirStore: r.their_store,
  theirLink: r.their_link, note: r.customer_note,
  matchedPrice: r.matched_price_cents ? money(r.matched_price_cents) : null,
  discount: r.discount_cents ? money(r.discount_cents) : null,
  discountReady: !!((r.ecom_discount_id || r.ls_credit_account_id) && r.discount_cents),
  itemLocked: !!r.ecom_discount_id,
  approvalCode: r.approval_code, codeExpiresAt: r.code_expires_at,
  declineReason: r.decline_reason, declineNote: r.decline_note,
  decidedBy: r.decided_by, decidedAt: r.decided_at,
  archived: !!r.archived_at, createdAt: r.created_at,
});
async function pmEmail(to: string[], subject: string, lines: string[]) {
  if (!RESEND_API_KEY || !to.length) return false;
  const cc = GIFT_NOTIFY_EMAILS.filter((e) => !to.includes(e));
  return await sendResend({ from: "Baby Central <support@mystrollers.com>", to,
    ...(cc.length ? { cc } : {}),
    reply_to: "support@mystrollers.com",
    subject, text: lines.join("\n"),
    html: lines.map((l) => l ? `<p>${escHtml(l)}</p>` : "").join("") });
}
async function priceMatchSubmit(req: Request, b: any, ip: string) {
  if (clean(b.website, 100)) return json(req, { ok: true }); // honeypot
  if (await rateLimited(`price-match:${ip}`, 5))
    return fail(req, "Too many requests. Please call Baby Central at 718-372-2229.", 429);
  const name = clean(b.customerName, 80);
  const cell = digits(b.customerCell);
  const email = clean(b.customerEmail, 200).toLowerCase();
  const product = clean(b.product, 200);
  const variant = clean(b.variant, 160);
  const productUrl = clean(b.productUrl, 500);
  const ourCents = pmCents(b.ourPrice), theirCents = pmCents(b.theirPrice);
  const theirStore = clean(b.theirStore, 120);
  const theirLink = clean(b.theirLink, 500);
  const note = cleanMessage(b.note, 500);
  if (!name) return fail(req, "Please enter your name.");
  if (cell.length !== 10) return fail(req, "Please enter your 10-digit cell number.");
  if (!isEmail(email)) return fail(req, "Please enter your email so we can send the answer.");
  if (!product) return fail(req, "Please enter the product name.");
  if (!ourCents) return fail(req, "Please enter our price.");
  if (!theirCents) return fail(req, "Please enter the other store's price.");
  if (theirCents >= ourCents)
    return fail(req, "That price is not lower than ours. If we made a mistake, call us at 718-372-2229.");
  if (theirLink && !/^https?:\/\//i.test(theirLink))
    return fail(req, "Please paste the full link to the other store's price, starting with https://");
  if (!theirLink && !theirStore)
    return fail(req, "Please paste the link to the other store's price, or write the store name.");
  let row: any = null;
  for (let i = 0; i < 5 && !row; i++) {
    const { data, error } = await db.from("price_match_requests").insert({
      public_code: pmCode("PMR-"), status: "waiting",
      customer_name: name, customer_cell: cell, customer_email: email,
      product_name: product, product_variant: variant || null, product_url: productUrl || null,
      our_price_cents: ourCents, their_price_cents: theirCents,
      their_store: theirStore || null, their_link: theirLink || null,
      customer_note: note || null,
    }).select("*").maybeSingle();
    if (data) row = data;
    else if (error && !String(error.message).includes("duplicate")) {
      logDbError("price-match-submit", error); return fail(req, GENERIC, 500);
    }
  }
  if (!row) return fail(req, GENERIC, 500);
  await audit("price-match-submit", `price-match:${ip}`,
    { code: row.public_code, ourCents, theirCents });
  const staffOk = await pmEmail(GIFT_NOTIFY_EMAILS,
    `Price Match Request — ${product} — ${money(ourCents)} → ${money(theirCents)} (${row.public_code})`,
    ["A customer asked us to match a price. It is waiting in the staff Price Match box.",
     "", `Product: ${product}`,
     ...(variant ? [`Variant: ${variant}`] : []),
     `Our price: ${money(ourCents)}  Their price: ${money(theirCents)}`,
     `Customer: ${name} · ${cell} · ${email}`,
     ...(theirStore ? [`Other store: ${theirStore}`] : []),
     ...(theirLink ? [`Their link: ${theirLink}`] : []),
     ...(productUrl ? [`Our product page: ${productUrl}`] : []),
     ...(note ? [`Customer note: ${note}`] : []),
     "", "Approve or decline here: https://gift.mystrollers.com/staff.html"]);
  const custOk = await pmEmail([email],
    `We got your price match request — Baby Central (${row.public_code})`,
    [`Hi ${name.split(" ")[0]},`, "",
     "Thank you. We got your price match request and we are checking it.",
     `Product: ${product}`,
     ...(variant ? [`Variant: ${variant}`] : []),
     `Our price: ${money(ourCents)}  Price you found: ${money(theirCents)}`,
     "", "We will email you the answer. Same item and color, brand new, " +
     "in stock at an authorized U.S. store. No clearance, open-box, coupons, " +
     "or marketplace sellers.",
     "", "Questions? Call Baby Central at 718-372-2229.",
     "Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223"]);
  if (!staffOk) await emailFailureAlert(`price-match-staff:${row.public_code}`,
    `Price match staff email ${row.public_code}`);
  return json(req, { ok: true, code: row.public_code, emailSent: custOk,
    message: "Thank you! We got your request. We will email you the answer." });
}

// Automated price-match discount (Mike Dec 23 2026): on approve,
// create + fund a real Lightspeed gift card for the DIFFERENCE
// (our price - matched price). Customer enters PM code in the
// gift-card box at online checkout / in store and pays the matched
// price. Same proven shape as birth gift cards: CreditAccount
// {name, code, description} no customer, funding Sale no customer,
// -amount Gift Card leg, complete with +amount "Price Match
// Discount" tender, balance must read exactly -amount.
// Retry-safe: LS ids saved on the row; balance 0 or -amount only.
// NOTE: Lightspeed cannot restrict a gift card to one product or
// enforce expiry — name/description carry product + expiry for
// staff, email tells customer 7 days / this product only.
async function createPriceMatchGiftCard(row: any): Promise<void> {
  if (!("ls_credit_account_id" in row) || !("ls_sale_id" in row) ||
      !("discount_cents" in row))
    throw new LsError("pm-setup", 0,
      "run sql/price-match-auto-discount-migration.sql in Supabase first");
  const code = clean(row.approval_code, 24).toUpperCase();
  const cents = Number(row.discount_cents) ||
    (Number(row.our_price_cents) - Number(row.matched_price_cents));
  if (!code || !(cents > 0))
    throw new LsError("pm-setup", 0, "missing PM code or discount amount");
  const amount = cents / 100;
  const expiry = receiptDate(row.code_expires_at);
  const rule = clean(`Price Match ${money(cents)} off - ${row.product_name}${row.product_variant ? " - " + row.product_variant : ""} - expires ${expiry}`, 180);
  let cardId = clean(row.ls_credit_account_id, 20);
  if (!cardId) {
    const created = await ls("CreditAccount.json", { method: "POST",
      body: JSON.stringify({ name: rule, code, description: rule }),
    }, "pm-giftcard-create");
    const card = created?.CreditAccount;
    cardId = clean(card?.creditAccountID, 20);
    if (!cardId || !isTrue(card?.giftCard))
      throw new LsError("pm-giftcard-create", 0,
        "Lightspeed did not return a gift card");
    const { error } = await db.from("price_match_requests")
      .update({ ls_credit_account_id: cardId, discount_cents: cents,
        updated_at: new Date().toISOString() })
      .eq("public_code", row.public_code);
    if (error) throw new LsError("pm-save-card", 0,
      `gift card ${code} created in Lightspeed (id ${cardId}) but saving it failed - do not approve again, tell Muse`);
    row.ls_credit_account_id = cardId; row.discount_cents = cents;
  }
  await ls(`CreditAccount/${cardId}.json`, { method: "PUT",
    body: JSON.stringify({ name: rule, description:
      `${rule}. PM code for ${row.customer_name} (${row.public_code}). Staff: only for this product, on/before ${expiry}.` }),
  }, "pm-giftcard-description").catch((e) =>
    console.error("gift-money pm card description failed",
      e instanceof LsError ? e.lsMessage : ""));
  const cardNow = await ls(`CreditAccount/${cardId}.json`, {}, "pm-giftcard-read");
  const cardAcct = cardNow?.CreditAccount;
  if (!cardAcct || !isTrue(cardAcct.giftCard) || !notArchived(cardAcct))
    throw new LsError("pm-giftcard-read", 0, "gift card missing/archived in Lightspeed");
  const balance = Number(cardAcct.balance) || 0;
  if (Math.abs(balance + amount) < 0.005) return; // already funded
  if (Math.abs(balance) >= 0.005)
    throw new LsError("pm-giftcard-verify", 0,
      `gift card balance is ${balance}, expected 0 or ${-amount} - needs staff/Muse`);
  const types = await paymentTypes("pricematch");
  if (!types.giftCard)
    throw new LsError("payment-types", 0, "Gift Card payment type not found");
  let saleId = clean(row.ls_sale_id, 20);
  if (!saleId) {
    const sale = await ls("Sale.json", { method: "POST",
      body: JSON.stringify({ shopID: await shopId(),
        employeeID: await employeeId(), registerID: await registerId(),
        SalePayments: { SalePayment: [{ amount: -amount,
          paymentTypeID: types.giftCard, creditAccountID: cardId }] } }),
    }, "pm-giftcard-sale-create");
    saleId = String(sale.Sale.saleID);
    const { error } = await db.from("price_match_requests")
      .update({ ls_sale_id: saleId, updated_at: new Date().toISOString() })
      .eq("public_code", row.public_code);
    if (error) throw new LsError("pm-save-sale", 0,
      `funding sale ${saleId} created but saving it failed - do not approve again, tell Muse`);
    row.ls_sale_id = saleId;
  }
  const existing = await ls(`Sale/${saleId}.json?load_relations=["SalePayments"]`,
    {}, "pm-giftcard-sale-read");
  const payments = asArray(existing?.Sale?.SalePayments?.SalePayment)
    .filter((x: any) => !isTrue(x.archived));
  const depositLeg = payments.some((x: any) =>
    Math.abs(Number(x.amount) + amount) < 0.005 &&
    [types.giftCard, types.credit].includes(String(x.paymentTypeID)) &&
    String(x.creditAccountID ?? cardId) === cardId);
  if (!depositLeg)
    throw new LsError("pm-giftcard-sale-read", 0,
      `funding sale ${saleId} has no deposit leg for this card - needs staff/Muse, not retrying blind`);
  const alreadyCollected = payments.some((x: any) =>
    Number(x.amount) > 0 && Math.abs(Number(x.amount) - amount) < 0.005 &&
    String(x.paymentTypeID) === types.gift);
  if (!isTrue(existing?.Sale?.completed))
    await ls(`Sale/${saleId}.json`, { method: "PUT",
      body: JSON.stringify(alreadyCollected ? { completed: true } : {
        completed: true, SalePayments: { SalePayment: [{
          amount, paymentTypeID: types.gift }] } }),
    }, "pm-giftcard-sale-complete");
  const after = await ls(`CreditAccount/${cardId}.json`, {}, "pm-giftcard-verify");
  const balanceAfter = Number(after?.CreditAccount?.balance) || 0;
  if (Math.abs(balanceAfter + amount) >= 0.005)
    throw new LsError("pm-giftcard-verify", 0,
      `gift card balance is ${balanceAfter}, expected ${-amount} - needs staff/Muse`);
}

// Item-only Price Match discount (Mike Dec 24 2026, replacing the
// gift-card PM code that worked on anything): on approve, create a
// Lightspeed eCom discount code (POST /discounts.json, Basic
// key:secret) type=price, amount=difference, applyTo=products with
// ONLY this product id, usageLimit=1, shipment=default (no free
// shipping), allowCombination=false, 7-day window. eCom locks to
// the PRODUCT, not the variant/color (no variant field in the API).
// Product id comes from the product page ?format=json (product.id).
// Retry-safe: ecom_discount_id saved on the row and re-verified;
// a lost create response is recovered by searching the code list
// for our exact code before creating another. Legacy rows that
// already have a gift card finish the old gift-card path instead.
async function ecomApi(path: string, init: any = {}, stage = "ecom"): Promise<any> {
  if (!ECOM_API_KEY || !ECOM_API_SECRET)
    throw new LsError("pm-ecom-setup", 0,
      "eCom discount not set up yet: add LIGHTSPEED_ECOM_API_KEY and LIGHTSPEED_ECOM_API_SECRET in Supabase secrets (eCom Settings > Developers > API keys, discounts write), then tap Retry");
  const r = await fetchTimeout(`${ECOM_API_BASE}/${path}`, {
    ...init,
    headers: { Accept: "application/json", "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${ECOM_API_KEY}:${ECOM_API_SECRET}`),
      ...(init.headers ?? {}) },
  }).catch(() => null);
  const data = r ? await r.json().catch(() => null) : null;
  if (!r || !r.ok) {
    const msg = clean(data?.error?.message ?? data?.message ??
      (typeof data?.error === "string" ? data.error : "") ??
      asArray(data?.errors).map((x: any) => x?.message ?? x).join("; "), 300);
    console.error("gift-money ecom stage=" + stage, "status=" + (r?.status ?? 0), msg);
    throw new LsError(stage, r?.status ?? 0,
      `Lightspeed eCom discount failed${r ? " (" + r.status + ")" : ""}${msg ? ": " + msg : ""} - tap Retry discount code`);
  }
  return data;
}
const pmDateNY = (d: Date) => new Intl.DateTimeFormat("en-CA",
  { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
async function pmProductId(row: any): Promise<string> {
  const saved = clean(row.ecom_product_id, 20);
  if (/^\d+$/.test(saved)) return saved;
  let u: URL | null = null;
  try { u = new URL(clean(row.product_url, 500)); } catch { u = null; }
  const allowed = !!u &&
    /(^|\.)(mystrollers\.com|babycentralny\.com|shoplightspeed\.com)$/.test(u.hostname);
  if (u && allowed) {
    // 1) Product page JSON (verified shape: product.id).
    for (const host of [...new Set(["www.mystrollers.com", u.hostname])]) {
      const r = await fetchTimeout(`https://${host}${u.pathname}?format=json`,
        { headers: { Accept: "application/json" } }).catch(() => null);
      const data = r?.ok ? await r.json().catch(() => null) : null;
      const id = clean(data?.product?.id ?? data?.product?.productId ?? data?.id, 20);
      if (/^\d+$/.test(id)) return id;
    }
    // 2) Product page HTML: only clearly-labelled product id fields
    // (never a bare variant id).
    const page = await fetchTimeout(`https://www.mystrollers.com${u.pathname}`,
      { headers: { Accept: "text/html" } }).catch(() => null);
    const html = page?.ok ? await page.text().catch(() => "") : "";
    const m = html.match(/"(?:product_id|productId)"\s*:\s*"?(\d{3,})"?/) ||
      html.match(/data-product-id=["'](\d{3,})["']/);
    if (m) return m[1];
    // 3) eCom API (Products Read): exact URL slug, then exact title.
    // Fallback only, so the paginated scan cost is paid on retry.
    const slug = u.pathname.split("/").filter(Boolean).pop()
      ?.replace(/\.html$/i, "").toLowerCase() ?? "";
    const wantTitle = clean(row.product_name, 200).toLowerCase();
    if (slug && ECOM_API_KEY && ECOM_API_SECRET) {
      for (let pageNo = 1; pageNo <= 12; pageNo++) {
        const listed = await ecomApi(
          `products.json?limit=250&page=${pageNo}&fields=id,url,title`,
          {}, "pm-ecom-product-lookup").catch(() => null);
        const items = asArray(listed?.products ?? listed?.product);
        if (!items.length) break;
        const hit = items.find((x: any) =>
          clean(x?.url, 300).toLowerCase().replace(/\.html$/i, "")
            .split("/").filter(Boolean).pop() === slug) ??
          items.find((x: any) =>
            clean(x?.title, 200).toLowerCase() === wantTitle);
        if (hit?.id && /^\d+$/.test(String(hit.id))) return String(hit.id);
        if (items.length < 250) break;
      }
    }
  }
  throw new LsError("pm-product", 0,
    "could not read the product id for this item, so the code cannot be locked to it - customer NOT emailed, tap Retry discount code");
}
// eCom returns discount fields in several shapes (products as a
// scalar, an id array, or objects; numbers as strings; isActive as
// 1/"true"). Normalise before judging, or a good code looks wrong,
// its id never saves (PM-FHEKVW, Dec 24 2026: ecom_discount_id
// stayed null), and every Retry re-creates / duplicates it.
function pmDiscountProductIds(d: any): string[] {
  const out: string[] = [];
  const walk = (v: any) => {
    if (v == null) return;
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (typeof v === "object") {
      const id = v.id ?? v.productId ?? v.product_id;
      if (id != null && /^\d+$/.test(String(id))) out.push(String(id));
      else Object.values(v).forEach(walk);
      return;
    }
    for (const part of String(v).split(/[^0-9]+/))
      if (/^\d+$/.test(part)) out.push(part);
  };
  walk(d?.products ?? d?.product ?? d?.productIds);
  return [...new Set(out)];
}
function pmDiscountMatches(d: any, row: any, productId: string, cents: number): boolean {
  const products = pmDiscountProductIds(d);
  const active = d?.isActive === true || d?.isActive === 1 ||
    clean(d?.isActive, 10).toLowerCase() === "true" ||
    clean(d?.isActive, 10) === "1";
  return clean(d?.code, 40).toUpperCase() ===
      clean(row.approval_code, 24).toUpperCase() &&
    active && clean(d?.type, 20).toLowerCase() === "price" &&
    Math.abs(Number(d?.discount) - cents / 100) < 0.005 &&
    ["products", "product"].includes(clean(d?.applyTo, 30).toLowerCase()) &&
    products.length === 1 && products[0] === productId &&
    Number(d?.usageLimit) === 1;
}
async function createPriceMatchItemDiscount(row: any): Promise<void> {
  if (!("ecom_discount_id" in row) || !("ecom_product_id" in row))
    throw new LsError("pm-setup", 0,
      "run sql/price-match-item-discount-migration.sql in Supabase first");
  const code = clean(row.approval_code, 24).toUpperCase();
  const cents = Number(row.discount_cents) ||
    (Number(row.our_price_cents) - Number(row.matched_price_cents));
  if (!code || !(cents > 0))
    throw new LsError("pm-setup", 0, "missing PM code or discount amount");
  const productId = await pmProductId(row);
  const saveIds = async (discountId: string) => {
    const { error } = await db.from("price_match_requests")
      .update({ ecom_discount_id: discountId, ecom_product_id: productId,
        discount_cents: cents, updated_at: new Date().toISOString() })
      .eq("public_code", row.public_code);
    if (error) throw new LsError("pm-save-discount", 0,
      `discount code ${code} created in eCom (id ${discountId}) but saving it failed - do not approve again, tell Muse`);
    row.ecom_discount_id = discountId; row.ecom_product_id = productId;
    row.discount_cents = cents;
  };
  const expires = row.code_expires_at ? new Date(row.code_expires_at)
    : new Date(Date.now() + 7 * 86400_000);
  // eCom codes expire at 00:00 on endDate, so end one day later to
  // give the customer the full 7 days the email promises.
  // eCom create wants products as a comma-list STRING ("4,5,6"
  // per developers.lightspeedhq.com/ecom/endpoints/discount),
  // not an array — [id] gave 400 "Invalid data input" on
  // PM-FHEKVW retry (Dec 24 2026) after key/orders permission fixed.
  const payload = { discount: {
    code, isActive: true, type: "price", discount: cents / 100,
    applyTo: "products", products: productId,
    shipment: "default", usageLimit: 1, timesUsed: 0, minimumAmount: 0,
    allowCombination: false,
    startDate: pmDateNY(new Date()),
    endDate: pmDateNY(new Date(expires.getTime() + 86400_000)),
  } };
  // Verify, and if eCom stored something different, PUT the exact
  // payload back and re-read. The id is saved BEFORE this runs, so
  // a mismatch holds the email and Retry repairs this same code
  // instead of creating a duplicate.
  const verifyOrRepair = async (discountId: string, first: any) => {
    if (pmDiscountMatches(first, row, productId, cents)) return;
    const got = await ecomApi(`discounts/${discountId}.json`, {},
      "pm-ecom-read").catch(() => null);
    if (pmDiscountMatches(got?.discount ?? got, row, productId, cents)) return;
    await ecomApi(`discounts/${discountId}.json`,
      { method: "PUT", body: JSON.stringify(payload) }, "pm-ecom-repair");
    const after = await ecomApi(`discounts/${discountId}.json`, {},
      "pm-ecom-verify");
    if (!pmDiscountMatches(after?.discount ?? after, row, productId, cents))
      throw new LsError("pm-ecom-verify", 0,
        `eCom discount ${code} (id ${discountId}) still does not match this item/amount after repair - customer NOT emailed, tap Retry discount code`);
  };
  const adopt = async (d: any) => {
    const discountId = clean(d?.id, 20);
    if (!discountId) return false;
    await saveIds(discountId);
    await verifyOrRepair(discountId, d);
    return true;
  };
  const existingId = clean(row.ecom_discount_id, 20);
  if (existingId) {
    const got = await ecomApi(`discounts/${existingId}.json`, {}, "pm-ecom-read");
    await verifyOrRepair(existingId, got?.discount ?? got);
    if (clean(row.ecom_product_id, 20) !== productId) await saveIds(existingId);
    return;
  }
  // Recover a create whose response was lost (or whose verify
  // failed before the id saved): find our exact code, adopt +
  // repair it. ?code= may not filter, so scan pages too.
  for (let pageNo = 1; pageNo <= 5; pageNo++) {
    const listed = await ecomApi(
      `discounts.json?code=${encodeURIComponent(code)}&limit=250&page=${pageNo}`,
      {}, "pm-ecom-list").catch(() => null);
    const items = asArray(listed?.discounts ?? listed?.discount);
    if (!items.length) break;
    const found = items.find((d: any) =>
      clean(d?.code, 40).toUpperCase() === code);
    if (found && await adopt(found)) return;
    if (items.length < 250) break;
  }
  let created: any;
  try {
    created = await ecomApi("discounts.json",
      { method: "POST", body: JSON.stringify(payload) }, "pm-ecom-create");
  } catch (e) {
    // Duplicate-code rejection means an earlier create landed:
    // recover it by exact code instead of failing every Retry.
    const msg = e instanceof LsError ? e.lsMessage : "";
    if (!/exist|duplicate|already|unique/i.test(msg)) throw e;
    const listed = await ecomApi(
      `discounts.json?code=${encodeURIComponent(code)}&limit=250`,
      {}, "pm-ecom-list").catch(() => null);
    const found = asArray(listed?.discounts ?? listed?.discount)
      .find((d: any) => clean(d?.code, 40).toUpperCase() === code);
    if (found && await adopt(found)) return;
    throw e;
  }
  const d = created?.discount ?? created;
  if (!d?.id)
    throw new LsError("pm-ecom-verify", 0,
      "eCom did not return a discount id - customer NOT emailed, tap Retry discount code");
  await adopt(d);
}
async function createPriceMatchDiscount(row: any): Promise<void> {
  // Already-approved legacy rows with a gift card finish that path;
  // every new approval gets the item-only eCom code.
  if (clean(row.ls_credit_account_id, 20) && !clean(row.ecom_discount_id, 20))
    return await createPriceMatchGiftCard(row);
  return await createPriceMatchItemDiscount(row);
}
function pmApprovedEmail(row: any): { subject: string; lines: string[] } {
  const matched = Number(row.matched_price_cents);
  const diff = Number(row.discount_cents) ||
    (Number(row.our_price_cents) - matched);
  return {
    subject: `Price match approved — ${row.product_name} — ${money(matched)} (${row.approval_code})`,
    lines: [`Hi ${clean(row.customer_name, 80).split(" ")[0]},`, "",
      "Good news! We matched the price.",
      `Product: ${row.product_name}`,
      ...(row.product_variant ? [`Variant: ${row.product_variant}`] : []),
      `Your price: ${money(matched)} (was ${money(row.our_price_cents)})`,
      "",
      `Your discount code: ${row.approval_code}`,
      `It takes ${money(diff)} off automatically.`,
      "How to use it: add this product to your cart on mystrollers.com, " +
      "then enter this code in the discount code box at checkout. " +
      "It only works on this product. In the store, show this email " +
      "and we will honor the matched price.",
      ...(row.product_url ? [`Product page: ${row.product_url}`] : []),
      `Good for 7 days, until ${receiptDate(row.code_expires_at)}. ` +
      "For this product only, one use.",
      "", "Questions? Call Baby Central at 718-372-2229.",
      "Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223"],
  };
}
async function staffPriceMatchRetry(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const id = clean(b.requestId, 60);
  const { data: row } = await db.from("price_match_requests").select("*")
    .eq("id", id).maybeSingle();
  if (!row) return fail(req, "Request not found.", 404);
  if (row.status !== "approved")
    return fail(req, "Only an approved request can retry the discount code.");
  try { await createPriceMatchDiscount(row); }
  catch (e) {
    const msg = e instanceof LsError ? e.lsMessage : "Lightspeed error";
    return fail(req, `Discount code not finished: ${msg}. Tap Retry discount code.`, 502);
  }
  const { subject, lines } = pmApprovedEmail(row);
  const sent = await pmEmail([row.customer_email], subject, lines);
  if (!sent) await emailFailureAlert(`price-match-customer:${row.public_code}`,
    `Price match customer email ${row.public_code}`);
  await audit("price-match-discount-retry", `price-match-audit:${ip}`,
    { code: row.public_code, by: staff.name });
  return json(req, { ok: true, request: pmView(row), emailSent: sent,
    message: `Discount code ${row.approval_code} ready (${money(row.discount_cents)} off).` +
      (sent ? " Customer emailed." : " Customer email did NOT send — call them.") });
}
async function staffPriceMatchList(req: Request, b: any, ip: string) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const { data, error } = await db.from("price_match_requests").select("*")
    .order("created_at", { ascending: false }).limit(100);
  if (error) { logDbError("staff-price-match-list", error); return fail(req, GENERIC, 500); }
  const rows = data ?? [];
  return json(req, { ok: true, requests: rows.map(pmView),
    waiting: rows.filter((r: any) => r.status === "waiting" && !r.archived_at).length,
    declineReasons: PM_DECLINE_REASONS });
}
async function staffPriceMatchDecide(req: Request, b: any, ip: string, approve: boolean) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const id = clean(b.requestId, 60);
  const { data: row } = await db.from("price_match_requests").select("*")
    .eq("id", id).maybeSingle();
  if (!row) return fail(req, "Request not found.", 404);
  if (row.status !== "waiting")
    return fail(req, `Already ${row.status} by ${row.decided_by ?? "staff"}. Refresh the page.`);
  const now = new Date().toISOString();
  let update: any, subject: string, lines: string[];
  if (approve) {
    const matched = pmCents(b.matchedPrice) || row.their_price_cents;
    if (matched <= 0 || matched > row.our_price_cents)
      return fail(req, "Matched price must be lower than or equal to our price.");
    const code = pmCode("PM-");
    const expires = new Date(Date.now() + 7 * 86400_000).toISOString();
    update = { status: "approved", matched_price_cents: matched,
      discount_cents: row.our_price_cents - matched,
      approval_code: code, code_expires_at: expires,
      decided_by: staff.name, decided_at: now, archived_at: null, updated_at: now };
    // Subject/lines built by pmApprovedEmail AFTER the automated
    // discount gift card is created + funded (below).
    subject = ""; lines = [];
  } else {
    const idx = Number(b.reasonIndex);
    if (!Number.isInteger(idx) || idx < 1 || idx > PM_DECLINE_REASONS.length)
      return fail(req, "Pick 1 of the 13 decline reasons first.");
    const reason = PM_DECLINE_REASONS[idx - 1];
    const note = cleanMessage(b.declineNote, 500);
    update = { status: "declined", decline_reason: reason,
      decline_note: note || null, decided_by: staff.name,
      decided_at: now, archived_at: null, updated_at: now };
    subject = `About your price match request — Baby Central (${row.public_code})`;
    lines = [`Hi ${clean(row.customer_name, 80).split(" ")[0]},`, "",
      "Thank you for asking. We checked your price match request.",
      `Product: ${row.product_name}`,
      ...(row.product_variant ? [`Variant: ${row.product_variant}`] : []),
      `Our price: ${money(row.our_price_cents)}  Price you found: ${money(row.their_price_cents)}`,
      "", `We cannot match this one: ${reason}`,
      ...(note ? [note] : []),
      "", "If you have a different link, send it and we will check again. " +
      "Or call us at 718-372-2229 — we are happy to help.",
      "", "Baby Central, 2436 McDonald Ave, Brooklyn, NY 11223"];
  }
  const { data: claimed, error } = await db.from("price_match_requests")
    .update(update).eq("id", id).eq("status", "waiting").select("*").maybeSingle();
  if (error) { logDbError("staff-price-match-decide", error); return fail(req, GENERIC, 500); }
  if (!claimed) return fail(req, "Already decided. Refresh the page.");
  await audit(approve ? "price-match-approved" : "price-match-declined",
    `price-match-audit:${ip}`, { code: row.public_code, by: staff.name });
  if (approve) {
    try { await createPriceMatchDiscount(claimed); }
    catch (e) {
      const msg = e instanceof LsError ? e.lsMessage : "Lightspeed error";
      await emailFailureAlert(`price-match-discount:${row.public_code}`,
        `Price match discount code ${row.public_code} not finished: ${msg}`);
      return fail(req,
        `Approved, but the discount code is not finished: ${msg}. ` +
        "Customer was NOT emailed yet. Tap Retry discount code.", 502);
    }
    ({ subject, lines } = pmApprovedEmail(claimed));
  }
  const sent = await pmEmail([row.customer_email], subject, lines);
  if (!sent) await emailFailureAlert(`price-match-customer:${row.public_code}`,
    `Price match customer email ${row.public_code}`);
  return json(req, { ok: true, request: pmView(claimed), emailSent: sent,
    message: approve
      ? `Approved ✓ Discount code ${claimed.approval_code} takes ${money(claimed.discount_cents)} off automatically at checkout. Price ${money(claimed.matched_price_cents)}.` +
        (sent ? " Customer emailed." : " Customer email did NOT send — call them.")
      : "Declined. " + (sent ? "Customer emailed the reason."
        : "Customer email did NOT send — call them.") });
}
async function staffPriceMatchArchive(req: Request, b: any, ip: string, archive: boolean) {
  const staff = await staffAuth(b);
  if (!staff) return fail(req, "Staff sign-in expired. Log in again.", 403);
  const id = clean(b.requestId, 60);
  const { data: row } = await db.from("price_match_requests").select("*")
    .eq("id", id).maybeSingle();
  if (!row) return fail(req, "Request not found.", 404);
  if (archive && row.status === "waiting")
    return fail(req, "This request is still waiting. Approve or decline it first, then archive.");
  const { data, error } = await db.from("price_match_requests").update({
    archived_at: archive ? new Date().toISOString() : null,
    archived_by: archive ? staff.name : null,
    updated_at: new Date().toISOString(),
  }).eq("id", id).select("*").maybeSingle();
  if (error) { logDbError("staff-price-match-archive", error); return fail(req, GENERIC, 500); }
  return json(req, { ok: true, request: pmView(data),
    message: archive ? "Archived. Hidden unless Show archived is on."
      : "Moved back to the list." });
}

// ---------- main ----------
Deno.serve(async (req: Request) => {
  const ip = clientIp(req);
  const url = new URL(req.url);
  try {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
    if (url.searchParams.get("action") === "stripe-webhook" && req.method === "POST")
      return await stripeWebhook(req);
    if (url.searchParams.get("action") === "text-webhook" && req.method === "POST")
      return await txWebhook(req, url);
    if (req.method === "GET")
      return json(req, { ok: true, service: "gift-money" });
    const b = await req.json().catch(() => ({}));
    switch (b.action) {
      case "health": return json(req, {
        ok: true, service: "gift-money",
        stripeConfigured: !!STRIPE_SECRET_KEY, webhookConfigured: !!STRIPE_WEBHOOK_SECRET,
        lightspeedConfigured: !!(LS_CLIENT_ID && LS_CLIENT_SECRET),
        dbKeySource: SERVICE_KEY_SOURCE, dbConfigured: !!(SUPABASE_URL && SERVICE_KEY),
        textProvider: TEXT_PROVIDER, staffEmailConfigured: !!RESEND_API_KEY,
        buyerReceiptConfigured: !!RESEND_API_KEY,
        textConfigured: TEXT_PROVIDER === "manual" ||
          (TEXT_PROVIDER === "ikeono" && !!IKEONO_API_KEY) ||
          (TEXT_PROVIDER === "twilio" && !!TWILIO_ACCOUNT_SID && !!TWILIO_FROM),
        minAmount: money(MIN_CENTS), maxAmount: money(MAX_CENTS),
        dailySummaryConfigured: !!DAILY_SUMMARY_SECRET,
        returnAlertConfigured: true,
        ownTextingConfigured: true, ownTextingMode: txConfig().mode,
        ownTextingProvider: txConfig().provider, ownTextingLive: txConfig().live,
        ownTextingFromNumber: txConfig().fromNumber,
        ownTextingHasKey: txConfig().hasKey, ownTextingReason: txConfig().reason,
        ownTextingMms: true,
        allGiftEmailsConfigured: !!RESEND_API_KEY,
        balanceLookupConfigured: true,
        embeddedCardConfigured: !!(STRIPE_SECRET_KEY && STRIPE_PUBLISHABLE_KEY),
        multiGiftConfigured: true,
        birthNotifyConfigured: true, birthNotifyLiveConfigured: true,
        birthWelcomeConfigured: true, birthWelcomeTestConfigured: true,
        birthGiftCardConfigured: true, birthBabyCodeConfigured: true,
        birthParentFriendConfigured: true, birthFriend5Configured: true,
        birthNewCustomerConfigured: true,
        groupCarryOverConfigured: true,
        registryStaffConfigured: true, registryArchiveConfigured: true, quoteRegistryConfigured: true,
        giftOrderArchiveConfigured: true, birthArchiveConfigured: true, birthArchiveAhConfigured: true, staffLoadAnConfigured: true,
        babiesTvConfigured: true,
        birthImageConfigured: true,
        birthLightspeedNoteConfigured: true,
        birthParentYesConfigured: true,
        groupOneMessageConfigured: true,
        groupStarterMessageLockedConfigured: true,
        groupEmbeddedCardConfigured: true,
        groupChipAmountsConfigured: true,
        groupWhoPendingConfigured: true,
        priceMatchConfigured: true, priceMatchAutoDiscountConfigured: true,
        priceMatchItemDiscountConfigured: !!(ECOM_API_KEY && ECOM_API_SECRET),
        priceMatchEcomNullFixConfigured: true,
        priceMatchEcom400FixConfigured: true,
        enteredIpConfigured: true, enteredGeoConfigured: true, babyCentralPosIp: BABY_CENTRAL_POS_IP,
        staffCancelOrderConfigured: true, staffCancelCodeConfigured: true,
        singleLeanTextConfigured: true,
        giftFunnelConfigured: true,
        storePhoneConfigured: true,
        storeLast10Configured: true,
        museTextConfigured: !!(MUSE_TEXT_PUBLIC_JWK.x && MUSE_TEXT_PUBLIC_JWK.y),
      });
      case "daily-summary": return await dailySummary(req, b);
      case "return-alert-check": return await returnAlertCheck(req, b);
      case "return-alert-enable": return await returnAlertEnable(req);
      case "return-alert-report-email": return await returnAlertReportEmail(req, b);
      case "staff-text-inbox":
      case "staff-text-thread":
      case "staff-text-send":
      case "staff-text-read":
      case "staff-text-assign":
      case "staff-text-contact":
      case "staff-text-gift-queue":
      case "staff-text-queue-send":
      case "staff-text-special-list":
      case "staff-text-special-save":
      case "staff-text-special-send":
      case "staff-text-optouts": return await staffText(req, b, ip);
      case "price-match-submit": return await priceMatchSubmit(req, b, ip);
      case "staff-price-match-list": return await staffPriceMatchList(req, b, ip);
      case "staff-price-match-approve": return await staffPriceMatchDecide(req, b, ip, true);
      case "staff-price-match-decline": return await staffPriceMatchDecide(req, b, ip, false);
      case "staff-price-match-retry": return await staffPriceMatchRetry(req, b, ip);
      case "staff-price-match-archive": return await staffPriceMatchArchive(req, b, ip, true);
      case "staff-price-match-unarchive": return await staffPriceMatchArchive(req, b, ip, false);
      case "birth-notify": return await birthNotify(req, b, ip);
      case "staff-birth-list": return await staffBirthList(req, b, ip);
      case "staff-birth-approve": return await staffBirthApprove(req, b, ip);
      case "staff-birth-reject": return await staffBirthReject(req, b, ip);
      case "staff-birth-archive": return await staffBirthArchive(req, b, ip, true);
      case "staff-birth-unarchive": return await staffBirthArchive(req, b, ip, false);
      case "staff-birth-redeem": return await staffBirthRedeem(req, b, ip);
      case "staff-birth-tv": return await staffBirthTv(req, b, ip);
      case "staff-birth-parent-yes": return await staffBirthParentYes(req, b, ip);
      case "staff-birth-edit": return await staffBirthEdit(req, b, ip);
      case "staff-birth-manual": return await staffBirthManual(req, b, ip);
      case "staff-tv-board-edit": return await staffTvBoardEdit(req, b, ip);
      case "tv-babies": return await tvBabies(req, b, ip);
      case "muse-pending-texts": return await musePendingTexts(req);
      case "muse-mark-text-sent": return await museMarkTextSent(req, b);
      case "muse-pending-birth-images": return await musePendingBirthImages(req);
      case "muse-mark-birth-image-sent": return await museMarkBirthImageSent(req, b);
      case "sample-emails": return await sampleEmails(req, b);
      case "search-customer": return await searchCustomer(req, b, ip);
      case "balance-lookup": return await balanceLookup(req, b, ip);
      case "selection-preview": return await selectionPreview(req, b, ip);
      case "create-checkout": return await createCheckout(req, b, ip);
      case "stripe-config": return json(req, { ok: true,
        publishableKey: STRIPE_PUBLISHABLE_KEY || null });
      case "create-payment-intent": return await createPaymentIntent(req, b, ip);
      case "create-multi-checkout": return await createMultiCheckout(req, b, ip);
      case "multi-claim": return await multiClaim(req, b, ip);
      case "multi-status": return await multiStatus(req, b, ip);
      case "create-manual": return await createManual(req, b, ip);
      case "manual-claim": return await manualClaim(req, b, ip);
      case "gift-status": return await giftStatus(req, b, ip);
      case "group-create": return await groupCreate(req, b, ip);
      case "group-view": return await groupView(req, b, ip);
      case "group-single-token": return await groupSingleToken(req, b, ip);
      case "group-chip": return await groupChip(req, b, ip);
      case "group-manual-claim": return await groupManualClaim(req, b, ip);
      case "staff-groups": return await staffGroups(req, b, ip);
      case "staff-group-confirm":
      case "staff-group-not-seen":
      case "staff-group-cancel":
      case "staff-group-resend-receipt":
      case "staff-group-archive":
      case "staff-group-unarchive":
      case "staff-group-close": return await staffGroupAction(req, b, ip, b.action);
      case "staff-login": return await staffLogin(req, b, ip);
      case "staff-admin-verify": return await staffAdminVerify(req, b, ip);
      case "store-check": {
        // Mike Dec 31 2026: gift page auto-fills store phone in store.
        // Boolean only — never return the IP (staff-only display rule).
        if (await rateLimited(`gift-store-check:${ip}`, 600))
          return json(req, { ok: true, inStore: false });
        await audit("gift-store-check", `gift-store-check:${ip}`, {});
        return json(req, { ok: true, inStore: ip === BABY_CENTRAL_POS_IP });
      }
      case "store-last10": {
        // Mike Dec 31 2026: in store only, left side shows the last
        // 10 gift-certificate recipients, tap to reuse. The store-IP
        // gate is the privacy rule: outside the store this returns
        // an empty list, always. No amounts/messages/buyers/balances.
        if (await rateLimited(`gift-store-last10:${ip}`, 600))
          return json(req, { ok: true, inStore: false, customers: [] });
        await audit("gift-store-last10", `gift-store-last10:${ip}`, {});
        if (ip !== BABY_CENTRAL_POS_IP)
          return json(req, { ok: true, inStore: false, customers: [] });
        const { data: rows } = await db.from("gift_money_orders")
          .select("recipient_name,recipient_phone,recipient_customer_id,paid_at,created_at")
          .in("status", ["paid", "fulfilling", "fulfilled", "needs_staff"])
          .order("paid_at", { ascending: false, nullsFirst: false })
          .limit(200);
        const seen = new Set<string>(); const customers: any[] = [];
        for (const r of rows ?? []) {
          const name = clean(r.recipient_name, 80);
          const cell = digits(r.recipient_phone);
          if (!name || cell.length !== 10 || cell === "7183722229") continue;
          if (/test/i.test(name)) continue;
          const key = String(r.recipient_customer_id || cell);
          if (seen.has(key)) continue;
          seen.add(key);
          customers.push({ name, cell, lastAt: r.paid_at || r.created_at || null });
          if (customers.length >= 10) break;
        }
        return json(req, { ok: true, inStore: true, customers });
      }
      case "funnel-event": return await funnelEvent(req, b, ip);
      case "staff-funnel": return await staffFunnel(req, b);
      case "notify-back-in-stock": return await notifyBackInStock(req, b, ip);
      case "staff-notify-list": return await staffNotifyList(req, b);
      case "staff-notify-done": return await staffNotifyDone(req, b, ip);
      case "search-event": return await searchEvent(req, b, ip);
      case "search-variant-resolve": return await searchVariantResolve(req, b, ip);
      case "staff-search-analytics": return await staffSearchAnalytics(req, b);
      case "staff-search-unblock": return await staffSearchUnblock(req, b);
      case "staff-search-block-ip": return await staffSearchBlockIp(req, b, ip);
      case "staff-search-block-edit": return await staffSearchBlockEdit(req, b, ip);
      case "staff-search-allow-ip": return await staffSearchAllowIp(req, b, ip);
      case "staff-search-allow-remove": return await staffSearchAllowRemove(req, b, ip);
      case "search-config": return await searchConfig(req, b);
      case "search-sku": return await searchSku(req, b, ip);
      case "search-variant-name": return await searchVariantName(req, b, ip);
      case "staff-search-rules": return await staffSearchRules(req, b);
      case "staff-search-rules-save": return await staffSearchRulesSave(req, b, ip);
      case "staff-search-brandrow-save": return await staffSearchBrandRowSave(req, b, ip);
      case "staff-search-update-now": return await staffSearchUpdateNow(req, b, ip);
      case "staff-search-stock-update": return await staffSearchStockUpdate(req, b, ip);
      case "search-stock-cron": return await searchStockCron(req);
      case "staff-search-review": return await staffSearchReview(req, b);
      case "staff-search-review-run": return await staffSearchReviewRun(req, b, ip);
      case "staff-search-suggestion-decide": return await staffSearchSuggestionDecide(req, b, ip);
      case "search-review-cron": return await searchReviewCron(req);
      case "staff-logout": return await staffLogout(req, b);
      case "staff-create-user": return await staffCreateUser(req, b, ip);
      case "staff-unlock": return await staffUnlock(req, b, ip);
      case "staff-search": return await staffSearch(req, b, ip);
      case "staff-balance-lookup": return await staffBalanceLookup(req, b, ip);
      case "staff-registries": return await staffRegistries(req, b, ip);
      case "staff-registry-detail": return await staffRegistryDetail(req, b, ip);
      case "staff-registry-archive":
        return await staffRegistryArchive(req, b, ip, true);
      case "staff-registry-unarchive":
        return await staffRegistryArchive(req, b, ip, false);
      case "staff-quote-lookup": return await staffQuoteLookup(req, b, ip);
      case "staff-quote-to-registry":
        return await staffQuoteToRegistry(req, b, ip);
      case "staff-resend-receipt":
      case "staff-resend-text":
      case "staff-mark-text-sent":
      case "staff-archive":
      case "staff-cancel-order":
      case "staff-unarchive":
      case "staff-confirm-manual":
      case "staff-manual-not-seen":
      case "staff-retry": return await staffOrderAction(req, b, ip, b.action);
      default: return fail(req, GENERIC, 400);
    }
  } catch (e) {
    console.error("gift-money", e instanceof LsError ? `${e.stage} ${e.status} ${e.lsMessage}` : e);
    return fail(req, GENERIC, 500);
  }
});
