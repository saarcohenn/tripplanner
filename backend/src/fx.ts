/**
 * Exchange rates, from two sources with different jobs:
 *
 *  - history: Frankfurter (European Central Bank reference rates — about 30 currencies, business
 *    days only), for converting an amount at the rate of the day it was spent. A published fixing
 *    never changes, so those rows are kept in SQLite for good (fx_history).
 *  - latest: open.er-api (~160 currencies, refreshed daily), for today's and upcoming amounts,
 *    undated ones, and every currency the ECB doesn't publish. Cached 12 h in settings, and lent
 *    from there for up to a week while the source is down.
 *
 * Both base URLs can be overridden (FX_HISTORY_URL, FX_LATEST_URL) — for a self-hosted Frankfurter,
 * or a local mock in tests. Every upstream call has a timeout and counts against per-minute budgets,
 * and a failure parks that upstream for a minute (a 429 for longer, and a Retry-After for as long as
 * it asks, up to an hour), so a dead rates service costs one slow request a minute rather than one
 * per page load, and its rates are back about a minute after it is.
 */
import { db, getSetting, setSetting } from "./db.js";

/**
 * `provisional`: rate_date is only the latest fixing so far, and the day's own may still come out
 * (the ECB publishes mid-afternoon in Frankfurt, which is already the next morning further east).
 */
export type DayRates = { rate_date: string; rates: Record<string, number>; provisional?: true };
export type HistoryStatus = "ok" | "partial" | "unavailable" | "unsupported_base" | "none";
export type History = {
  status: HistoryStatus;
  days: Record<string, DayRates>;
  /** Every asked date that has no rates, for whatever reason. */
  missing: string[];
  /** The dates in `missing` that are more than MAX_AGE_YEARS back: never fetched, by rule. */
  too_old: string[];
};
export type Latest = { rates: Record<string, number>; as_of: string | null; cached: boolean };

type Series = Record<string, Record<string, number>>; // fixing date -> code -> units per 1 base
type Source = "history" | "latest";

const TIMEOUT_MS = 5_000;
// After a failure, that upstream is left alone this long. Short, because a page whose answer had
// rates missing asks again every minute it's open (useRateBook in frontend/src/fx.ts): parked for
// 5 min, day rates stayed off for over 5 min after the source was back.
const COOLDOWN_MS = 60_000;
const RATE_LIMITED_MS = 5 * 60_000;     // ...but this long after a 429 that doesn't say for how long
const MAX_RETRY_AFTER_MS = 3600_000;    // ...and never longer than this, whatever an upstream asks for
const PROVISIONAL_TTL_MIN = 60;         // a day whose own fixing isn't out yet is re-asked after this
const LATEST_TTL_MS = 12 * 3600_000;
const LATEST_KEPT_MS = 7 * 24 * 3600_000; // ...and with its source down, an answer up to this old still stands in
const UNKNOWN_TTL_MS = 3600_000;         // a code today's source doesn't know isn't asked about again for this long
const CURRENCIES_TTL_MS = 7 * 24 * 3600_000;
const LOOKBACK_DAYS = 7;                 // longest TARGET closure is 4 days (Good Friday..Easter Monday)
const WINDOW_DAYS = 92;                  // one upstream request spans at most this many days
const MAX_WINDOWS = 6;                   // per API call; the rest come back as `missing`
const MAX_PER_MINUTE = 30;               // upstream requests per minute to each source, whole server
const MAX_PER_USER_PER_MINUTE = 12;      // ...and per account, so one account can't use up everyone's
const MAX_AGE_YEARS = 10;                // older dates are never fetched: bounds what one account can make us store
const FIRST_FIXING = "1999-01-04";       // the ECB series starts here

export const MAX_DATES = 400;
export const MAX_SYMBOLS = 40;

/**
 * An upstream's base URL: the env override, or the default when it's unset. An override that
 * isn't an http(s) URL turns that source off, with one error at startup. Falling back to the
 * default instead would quietly send the dates to the very host the admin meant to replace.
 */
function sourceUrl(env: string, fallback: string, what: string): string | null {
  const raw = (process.env[env] || "").trim();
  if (!raw) return fallback;
  let protocol = "";
  try { protocol = new URL(raw).protocol; } catch { /* not a URL at all */ }
  if (protocol === "http:" || protocol === "https:") return raw.replace(/\/+$/, "");
  console.error(`FX: ${env} must be an http:// or https:// URL. ${what} are turned off until it is fixed.`);
  return null;
}
const SOURCES: Record<Source, { url: string | null }> = {
  history: { url: sourceUrl("FX_HISTORY_URL", "https://api.frankfurter.dev/v1", "Day rates") },
  latest: { url: sourceUrl("FX_LATEST_URL", "https://open.er-api.com/v6/latest", "Today's rates") },
};

// ---------- dates: plain UTC date-only strings ----------
export function isIsoDate(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
const addDays = (s: string, n: number) =>
  new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const utcToday = () => new Date().toISOString().slice(0, 10);

/** The oldest date day rates are served for: MAX_AGE_YEARS before today, to the day. */
function oldestServed(today: string): string {
  const [y, m, d] = today.split("-").map(Number);
  const back = new Date(Date.UTC(y - MAX_AGE_YEARS, m - 1, d)).toISOString().slice(0, 10);
  return back < FIRST_FIXING ? FIRST_FIXING : back;
}

/**
 * The dates to fetch, grouped into as few upstream requests as possible without one giant span:
 * a JR Pass bought in May and a December trip are two small requests, not a seven-month one. Each
 * window starts a week early, so a Monday (or the Tuesday after Easter) always has a fixing before
 * it to fall back to, and ends a week late (never past today), so a weekend's answer can be proven
 * final by a later fixing.
 */
export function planWindows(dates: string[], today = utcToday()) {
  const windows: { from: string; to: string; dates: string[] }[] = [];
  for (const d of [...new Set(dates)].sort()) {
    const w = windows[windows.length - 1];
    if (w && daysBetween(w.dates[0], d) <= WINDOW_DAYS) w.dates.push(d);
    else windows.push({ from: "", to: "", dates: [d] });
  }
  for (const w of windows) {
    const from = addDays(w.dates[0], -LOOKBACK_DAYS);
    const to = addDays(w.dates[w.dates.length - 1], LOOKBACK_DAYS);
    w.from = from < FIRST_FIXING ? FIRST_FIXING : from;
    w.to = to > today ? today : to;
  }
  return windows;
}

/**
 * Each date takes the newest fixing on or before it, so a Saturday gets Friday's. The answer is
 * final once the series proves it can't change: a fixing on that very day, or one after it (so the
 * day really had none). Otherwise the day's own fixing may simply not be published yet.
 */
export function resolve(series: Series, dates: string[]) {
  const fixings = Object.keys(series).filter(isIsoDate).sort();
  const out = new Map<string, DayRates & { final: boolean }>();
  for (const d of dates) {
    let i = fixings.length - 1;
    while (i >= 0 && fixings[i] > d) i--;
    if (i < 0) continue;
    out.set(d, { rate_date: fixings[i], rates: series[fixings[i]], final: fixings[i] === d || i < fixings.length - 1 });
  }
  return out;
}

/** Keep finite positive numbers under 3-letter codes; whatever else an upstream sends is dropped. */
function cleanRates(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (/^[A-Z]{3}$/.test(k) && typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
    }
  }
  return out;
}

// ---------- upstream plumbing: timeout, cooldown after a failure, per-minute budgets ----------
const cooldownUntil = new Map<Source, number>();
const NOT_FOUND = Symbol("not found");

// All the app is ever told when an upstream can't be used. Why goes to the server log: the reason
// names the upstream's address, which is the admin's business, not every signed-in account's.
const upstreamError = () => Object.assign(new Error("Exchange rates are unavailable right now."), { status: 502 });

/**
 * Leave an upstream alone for a while, and say so once in the log, where an admin will look. A
 * longer pause already set stands: a request that was out when a 429 came back, and then fails
 * too, mustn't cut the 429's wait down to its own minute.
 */
function pause(which: Source, ms: number, why: string) {
  const until = Date.now() + ms;
  if (until <= (cooldownUntil.get(which) ?? 0)) return;
  cooldownUntil.set(which, until);
  const howLong = ms < 60_000 ? `${Math.ceil(ms / 1000)} s` : `${Math.ceil(ms / 60_000)} min`;
  console.warn(`FX: ${which} rates ${why}; not asking again for ${howLong}.`);
}

/** How long a Retry-After asks to be left alone, in seconds or as a date, up to an hour; or null. */
function retryAfterMs(r: Response): number | null {
  const v = r.headers.get("retry-after")?.trim() ?? "";
  if (!v) return null;
  const ms = /^\d+$/.test(v) ? Number(v) * 1000 : Date.parse(v) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : null;
}

// When recent upstream requests went out, per source: the whole server's, and each account's.
const recent = new Map<Source, { all: number[]; byUser: Map<string, number[]> }>();

/** Takes one request from this minute's budgets for `which`, or returns false if either is used up. */
function spendBudget(which: Source, user: string): boolean {
  const now = Date.now();
  const fresh = (list: number[]) => {
    while (list.length && now - list[0] >= 60_000) list.shift();
    return list;
  };
  const spent = recent.get(which) || { all: [], byUser: new Map<string, number[]>() };
  recent.set(which, spent);
  const mine = fresh(spent.byUser.get(user) || []);
  if (fresh(spent.all).length >= MAX_PER_MINUTE || mine.length >= MAX_PER_USER_PER_MINUTE) return false;
  spent.all.push(now);
  mine.push(now);
  spent.byUser.set(user, mine);
  return true;
}

/** GET one upstream URL as JSON, charged to `user`'s budget for that source and the server's. */
async function getJson(which: Source, path: string, user = ""): Promise<any> {
  const { url } = SOURCES[which];
  if (!url) throw upstreamError(); // turned off: said once in the log, at startup
  if (Date.now() < (cooldownUntil.get(which) || 0)) throw upstreamError();
  if (!spendBudget(which, user)) throw upstreamError();
  let r: Response;
  try {
    r = await fetch(`${url}${path}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: "application/json" },
      // A rates API that answers with a redirect has moved or is misconfigured. Following it
      // would send the request to a host nobody configured.
      redirect: "error",
    });
  } catch (e: any) {
    const why = e?.name === "TimeoutError" ? "timeout" : e?.cause?.message || e?.message || String(e);
    pause(which, COOLDOWN_MS, `unreachable (${why})`);
    throw upstreamError();
  }
  if (r.status === 404 || r.status === 422) return NOT_FOUND;
  if (!r.ok) {
    // A 429 or 503 may say how long to wait. A 429 that doesn't still means "too often", so it
    // waits longer than any other failure.
    const asked = r.status === 429 || r.status === 503 ? retryAfterMs(r) : null;
    pause(which, asked ?? (r.status === 429 ? RATE_LIMITED_MS : COOLDOWN_MS), `failed (${r.status})`);
    throw upstreamError();
  }
  try {
    return await r.json();
  } catch {
    pause(which, COOLDOWN_MS, "sent something that isn't JSON");
    throw upstreamError();
  }
}

/** Serialises work per key, so two tabs opening the same trip make one upstream call, not two. */
const chains = new Map<string, Promise<unknown>>();
function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) || Promise.resolve()).catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  chains.set(key, tail);
  void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return run;
}

// ---------- history ----------
const upsert = db.prepare(
  `INSERT INTO fx_history (base, date, rate_date, rates_json, final) VALUES (?, ?, ?, ?, ?)
   ON CONFLICT(base, date) DO UPDATE SET rate_date = excluded.rate_date, rates_json = excluded.rates_json,
     final = excluded.final, fetched_at = datetime('now')`
);

const dayRates = (rate_date: string, rates: Record<string, number>, final: boolean): DayRates =>
  final ? { rate_date, rates } : { rate_date, rates, provisional: true };

function cachedDays(base: string, dates: string[]) {
  const out = new Map<string, DayRates>();
  if (!dates.length) return out;
  const rows = db.prepare(
    `SELECT date, rate_date, rates_json, final FROM fx_history
     WHERE base = ? AND date IN (${dates.map(() => "?").join(",")})
       AND (final = 1 OR fetched_at > datetime('now', ?))`
  ).all(base, ...dates, `-${PROVISIONAL_TTL_MIN} minutes`) as { date: string; rate_date: string; rates_json: string; final: number }[];
  for (const r of rows) out.set(r.date, dayRates(r.rate_date, JSON.parse(r.rates_json), r.final === 1));
  return out;
}

/** Which codes the history source publishes; null when that can't be found out right now. */
async function historyCodes(user: string): Promise<Set<string> | null> {
  const raw = getSetting("fx_history_currencies");
  if (raw) {
    try {
      const c = JSON.parse(raw);
      if (Date.now() - c.ts < CURRENCIES_TTL_MS) return new Set(c.codes);
    } catch { /* refetch */ }
  }
  try {
    const data = await getJson("history", "/currencies", user);
    const codes = data === NOT_FOUND ? [] : Object.keys(data || {}).filter((k) => /^[A-Z]{3}$/.test(k));
    if (!codes.length) return null;
    setSetting("fx_history_currencies", JSON.stringify({ ts: Date.now(), codes }));
    return new Set(codes);
  } catch {
    return null;
  }
}

/**
 * Rates for each date (units per 1 `base`, limited to `symbols` when given). Some dates come back
 * in `missing` without anyone being asked: dates after today (UTC), and dates more than
 * MAX_AGE_YEARS back, which are also listed in `too_old` so the app can say why. Any upstream
 * request is charged to `user`; past either budget, the dates it would have fetched come back
 * missing too, like any other failure, and the rest of the answer stands.
 */
export async function getHistory(base: string, dates: string[], symbols: string[] | null, user = ""): Promise<History> {
  const today = utcToday();
  const oldest = oldestServed(today);
  const unique = [...new Set(dates)].sort();
  const tooOld = unique.filter((d) => d < oldest);
  const future = unique.filter((d) => d > today);
  const wanted = unique.filter((d) => d >= oldest && d <= today);
  if (!wanted.length) {
    return { status: future.length ? "unavailable" : "none", days: {}, missing: [...tooOld, ...future], too_old: tooOld };
  }

  let failed = false;
  let unsupported = false;
  const found = await withLock(`history:${base}`, async () => {
    const have = cachedDays(base, wanted); // re-read inside the lock: the request ahead may have filled it
    const need = wanted.filter((d) => !have.has(d));
    if (!need.length) return have;

    const codes = await historyCodes(user);
    if (codes && !codes.has(base)) { unsupported = true; return have; }

    // Newest first: past the cap, what waits for the next request is an old one-off purchase,
    // not the trip itself.
    for (const [i, w] of planWindows(need, today).reverse().entries()) {
      if (i >= MAX_WINDOWS) { failed = true; continue; }
      try {
        const data = await getJson("history", `/${w.from}..${w.to}?base=${base}`, user);
        // No fixings in the window, or a base the source doesn't know. Only the currency list can
        // tell those apart, so this counts as unavailable — a wrong FX_HISTORY_URL must not read
        // as "there are no day rates for ILS".
        if (data === NOT_FOUND) { failed = true; continue; }
        if (data?.base && data.base !== base) throw new Error(`asked for ${base}, got ${data.base}`);
        const series: Series = {};
        for (const [day, rates] of Object.entries(data?.rates || {})) if (isIsoDate(day)) series[day] = cleanRates(rates);
        // Cache every calendar day the window can answer, not only the ones asked for, so the next
        // expense on a day in between is a cache hit.
        const span: string[] = [];
        for (let d = w.from; d <= w.to; d = addDays(d, 1)) span.push(d);
        db.transaction(() => {
          for (const [d, r] of resolve(series, span)) {
            upsert.run(base, d, r.rate_date, JSON.stringify(r.rates), r.final ? 1 : 0);
            if (w.dates.includes(d)) have.set(d, dayRates(r.rate_date, r.rates, r.final));
          }
        })();
        if (w.dates.some((d) => !have.has(d))) failed = true;
      } catch {
        failed = true;
      }
    }
    return have;
  });

  const days: Record<string, DayRates> = {};
  for (const [d, r] of found) {
    days[d] = {
      ...r,
      rates: symbols ? Object.fromEntries(symbols.filter((s) => s in r.rates).map((s) => [s, r.rates[s]])) : r.rates,
    };
  }
  const missing = [...tooOld, ...wanted.filter((d) => !found.has(d)), ...future];
  // The status is about fetching: dates too old to ask for don't make an answer partial.
  const status: HistoryStatus = unsupported ? "unsupported_base"
    : !failed && !future.length && found.size === wanted.length ? "ok"
    : Object.keys(days).length ? "partial" : "unavailable";
  return { status, days, missing, too_old: tooOld };
}

// ---------- latest ----------
const latestInFlight = new Map<string, Promise<Latest>>();
// Codes the source answered "not found" for, and when: asked again only after UNKNOWN_TTL_MS.
const unknownSince = new Map<string, number>();

const keptLatest = db.prepare("SELECT value FROM settings WHERE key GLOB 'fx_[A-Z][A-Z][A-Z]'");

/**
 * Whether today's source may have rates for `code`, which has no answer of its own kept. Each
 * answer it gives lists every code it has (about 160), so the answers kept here hold its list, and
 * a code missing from all of them is refused without asking. A made-up code used to cost an
 * upstream request each, a dozen a minute from one account, until the source's rate limit paused
 * today's rates for everyone. Before any answer is kept (a new server) there's no list to go by,
 * so each code is asked about at most once an hour (unknownSince).
 */
function mayHaveRates(code: string): boolean {
  let listed = false;
  // Row by row: a real code is on the first answer's list, so only a made-up one reads them all.
  for (const { value } of keptLatest.iterate() as IterableIterator<{ value: string }>) {
    try {
      const rates = JSON.parse(value).rates;
      if (!rates || typeof rates !== "object" || !Object.keys(rates).length) continue;
      if (Object.hasOwn(rates, code)) return true;
      listed = true;
    } catch { /* unreadable: no evidence either way */ }
  }
  return !listed;
}

/**
 * Today's rates for `base`. With the source down, the last ones kept, up to a week old: a rate that
 * is a few days off beats leaving every upcoming booking out of the totals. Throws when there are none,
 * or when the source doesn't know the code. An upstream request is charged to `user`, like a history one.
 */
export function getLatest(base: string, user = ""): Promise<Latest> {
  const key = `fx_${base}`;
  const raw = getSetting(key);
  let kept: (Latest & { ts: number }) | null = null;
  if (raw) {
    try {
      const c = JSON.parse(raw);
      kept = { ts: Number(c.ts) || 0, rates: c.rates, as_of: c.as_of ?? null, cached: true };
      if (Date.now() - kept.ts < LATEST_TTL_MS) return Promise.resolve(kept);
    } catch { /* refetch */ }
  }
  // Rates kept for a code prove that the source knew it: they're lent whatever it answers now.
  const lent = kept?.rates && Date.now() - kept.ts < LATEST_KEPT_MS ? kept : null;
  if (Date.now() - (unknownSince.get(base) ?? -Infinity) < UNKNOWN_TTL_MS) {
    return lent ? Promise.resolve(lent) : Promise.reject(upstreamError());
  }
  // A code with an answer of its own kept, however old, is known, whether or not that answer lists
  // its base. Any other has to be on the source's list.
  if (raw == null && !mayHaveRates(base)) return Promise.reject(upstreamError());
  const running = latestInFlight.get(base);
  if (running) return running;
  const p = (async () => {
    const data = await getJson("latest", `/${base}`, user);
    // A code the source doesn't know, whether it says so with a 404 or in the body of a 200.
    const unknown = data === NOT_FOUND || data?.["error-type"] === "unsupported-code";
    if (unknown) unknownSince.set(base, Date.now());
    if (unknown || data?.result !== "success" || !data.rates) throw upstreamError();
    const rates = cleanRates(data.rates);
    const as_of = data.time_last_update_unix ? new Date(data.time_last_update_unix * 1000).toISOString() : null;
    setSetting(key, JSON.stringify({ ts: Date.now(), rates, as_of }));
    return { rates, as_of, cached: false };
  })().catch((e) => {
    if (lent) return lent;
    throw e;
  }).finally(() => latestInFlight.delete(base));
  latestInFlight.set(base, p);
  return p;
}
