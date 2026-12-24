import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { useMinuteClock } from "./clock";
import { useConnection } from "./connection";
import { fmtMoney } from "./currencies";
import { fmtDayLabel, isoDate, parseDate } from "./plan";
import type { TripDetail } from "./types";

/**
 * Money in the home currency, at the rate of the day it was spent.
 *
 * Every total on Expenses and Bookings goes through `convert` — the summary, the category ring,
 * the city bars, each day's card and each row's "≈" line — so they can't disagree about which
 * rate an amount used. The server sends two kinds of rate in one response: each past day's
 * (ECB reference rates, ~30 currencies, business days only) and today's (~160 currencies).
 */

/** `provisional`: rate_date is only the latest fixing so far; the day's own may still come out. */
export type DayRates = { rate_date: string; rates: Record<string, number>; provisional?: boolean };
export type FxResponse = {
  base: string;
  /** Today's rates: units of each currency per 1 base. Null when the source is down. */
  rates: Record<string, number> | null;
  latest?: { status: "ok" | "unavailable"; as_of: string | null };
  history?: {
    status: "ok" | "partial" | "unavailable" | "unsupported_base" | "none";
    days: Record<string, DayRates>;
    missing: string[];
    /** Missing because they're further back than the server keeps day rates for. */
    too_old?: string[];
  };
};

export type RateBook = {
  home: string;
  /** This device's date — what "today" means for the person holding the phone. */
  today: string;
  data: FxResponse | null;
  /** The currencies `data`'s day rates were asked for. One added since isn't known yet. */
  asked: ReadonlySet<string>;
  loading: boolean;
  /** False until the first answer (or failure) is in: before that no total is honest. */
  ready: boolean;
};

export type Basis =
  | { kind: "same" }
  /**
   * That day's rate. rateDate is earlier on a weekend or bank holiday, when none is published, and
   * also, `provisional`, on a weekday whose own isn't out yet: the ECB publishes mid-afternoon in
   * Frankfurt, which is already the next morning in Tokyo.
   */
  | { kind: "day"; date: string; rateDate: string; provisional?: boolean }
  /**
   * Dated today or later: today's rate, which is the right one rather than a fallback. `ahead`: after
   * today, so it goes on moving with the rate until that day, and the note under a total counts it.
   */
  | { kind: "today"; ahead?: boolean }
  /**
   * Should have had its own day's rate but got today's. `code` is the currency without day rates.
   * "pending": its day's rate is being fetched right now, so today's stands in for a moment.
   */
  | { kind: "approx"; why: "undated" | "no-day-rate" | "too-old" | "unavailable" | "pending"; code?: string }
  /** No rate anywhere: left out of every total, and said so. */
  | { kind: "none" }
  /** No rate yet: the first answer hasn't arrived. Left out, and nothing is said until it has. */
  | { kind: "pending" };

export type Converted = { value: number | null; basis: Basis };

/** How far back the server keeps day rates (MAX_AGE_YEARS in backend/src/fx.ts). */
const DAY_RATE_YEARS = 10;

/** A real calendar date as YYYY-MM-DD, or null — a typo'd imported date must not pick a rate. */
export function validDate(s: string | null | undefined): string | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = parseDate(s);
  return d && isoDate(d) === s ? s : null;
}

/**
 * The day whose rate an amount is converted at. An expense's is its own date. A booking's is the day
 * it was paid ("Paid on" in its card), and until that's filled in, the day it starts (check-in,
 * departure). Only the rate: everywhere else a booking stays on its own dates.
 */
export const fxDate = (item: { date: string | null; paid_date?: string | null }) =>
  validDate(item.paid_date) ?? validDate(item.date);

const code = (c: string | null | undefined) => (c || "").trim().toUpperCase();

export function convert(book: RateBook, amount: number, currency: string, date: string | null): Converted {
  const cur = code(currency);
  if (cur === book.home) return { value: amount, basis: { kind: "same" } };
  const latest = book.data?.rates?.[cur];
  const atToday = (basis: Basis): Converted =>
    latest ? { value: amount / latest, basis } : { value: null, basis: { kind: book.ready ? "none" : "pending" } };
  if (!date) return atToday({ kind: "approx", why: "undated" });
  if (date >= book.today) return atToday({ kind: "today", ahead: date > book.today });
  const history = book.data?.history;
  const day = history?.days[date];
  const rate = day?.rates[cur];
  if (day && rate) {
    // A weekend never gets a fixing, so the Friday before is its answer even before Monday's proves it.
    const weekend = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());
    const provisional = !!day.provisional && !weekend;
    return { value: amount / rate, basis: { kind: "day", date, rateDate: day.rate_date, provisional } };
  }
  if (history?.status === "unsupported_base") return atToday({ kind: "approx", why: "no-day-rate", code: book.home });
  if (history?.too_old?.includes(date)) return atToday({ kind: "approx", why: "too-old" });
  // The day came back without this currency although it was asked for: the ECB doesn't publish it.
  if (day && book.asked.has(cur)) return atToday({ kind: "approx", why: "no-day-rate", code: cur });
  // Not in the answer we hold (a date or currency added since): the one on its way may have it.
  if (book.loading) return atToday({ kind: "approx", why: "pending" });
  return atToday({ kind: "approx", why: "unavailable" });
}

/**
 * An amount in a currency other than home, at its own day's rate: what a budget in that currency is
 * compared with. Null when there's no rate for it.
 */
export function convertTo(book: RateBook, target: string, amount: number, currency: string, date: string | null): number | null {
  if (code(currency) === code(target)) return amount;
  const at = (day: string | null) => [convert(book, amount, currency, day), convert(book, 1, target, day)];
  let [value, unit] = at(date);
  // That day's rate for only one of the two (none are published for VND): today's for both then. One of
  // each would add what the home currency did in between, and show everyone another share of the budget.
  const kinds = [value.basis.kind, unit.basis.kind];
  if (kinds.includes("day") && kinds.includes("approx")) [value, unit] = at(book.today);
  return value.value != null && unit.value ? value.value / unit.value : null;
}

/** A running total that remembers what it couldn't convert exactly, for the line under it. */
export class HomeTotal {
  value = 0;
  /** How many amounts made it into `value`. */
  counted = 0;
  /** How many of those were converted from another currency. */
  converted = 0;
  undated = 0;
  tooOld = 0;
  unavailable = 0;
  dayRated = 0;
  ahead = 0;
  notOutYet = 0;
  noDayRate = new Set<string>();
  uncounted = new Map<string, number>();

  add(c: Converted, amount: number, currency: string): number {
    if (c.value == null) {
      this.uncounted.set(code(currency), (this.uncounted.get(code(currency)) || 0) + amount);
      return 0;
    }
    this.value += c.value;
    this.counted++;
    if (c.basis.kind !== "same") this.converted++;
    if (c.basis.kind === "day") {
      this.dayRated++;
      if (c.basis.provisional) this.notOutYet++;
    }
    if (c.basis.kind === "today" && c.basis.ahead) this.ahead++;
    if (c.basis.kind === "approx") {
      if (c.basis.why === "undated") this.undated++;
      else if (c.basis.why === "too-old") this.tooOld++;
      else if (c.basis.why === "unavailable") this.unavailable++;
      else if (c.basis.why === "no-day-rate" && c.basis.code) this.noDayRate.add(c.basis.code);
      // "pending" adds nothing to say: the note under the total waits for the answer.
    }
    return c.value;
  }
}

/**
 * The rates a total used, for the heading over it: "at each day's exchange rate". Empty while they
 * load, and when nothing was converted, so a heading only names rates where it's true. The amounts
 * among day-rated ones that got today's instead are counted by approxNote.
 */
export function ratesUsed(t: HomeTotal, book: RateBook): string {
  if (book.loading || !t.converted) return "";
  return t.dayRated ? "at each day's exchange rate" : "at today's rate";
}

/** "≈ …" under a total, or null when every amount used the rate it should have. */
export function approxNote(t: HomeTotal, book: RateBook): string | null {
  if (book.loading) return null; // a date added a moment ago hasn't had its rate fetched yet
  const notes: string[] = [];
  if (book.data?.history?.status === "unsupported_base" && t.noDayRate.has(book.home)) {
    notes.push(`No day rates are published for ${book.home}, so everything is at today's rate.`);
  } else if (t.unavailable > 0 && t.dayRated === 0) {
    notes.push("Day rates couldn't be fetched right now, so everything is at today's rate.");
  } else {
    const parts: string[] = [];
    // Only beside day-rated ones: with none, the heading already says it's all at today's rate.
    if (t.ahead && t.dayRated) parts.push(t.ahead === 1 ? "1 for a day still ahead" : `${t.ahead} for days still ahead`);
    if (t.undated) parts.push(`${t.undated} without a date`);
    if (t.tooOld) parts.push(`${t.tooOld} from over ${DAY_RATE_YEARS} years ago (day rates go back ${DAY_RATE_YEARS} years)`);
    const codes = [...t.noDayRate].sort();
    if (codes.length) parts.push(`${codes.join(", ")} (no day rates published)`);
    if (t.unavailable) parts.push(`${t.unavailable} whose day rate couldn't be fetched`);
    if (parts.length) notes.push(`At today's rate: ${parts.join("; ")}.`);
    if (t.notOutYet) notes.push(`${t.notOutYet} at the latest published rate, as none is out for their day yet.`);
  }
  // While its source is down the server goes on answering with the last one it had, up to a week old.
  // A day or two behind is normal, since the source updates once a day.
  const asOf = book.data?.latest?.as_of?.slice(0, 10);
  if (asOf && t.converted > t.dayRated && Date.parse(book.today) - Date.parse(asOf) > 2 * 86_400_000) {
    notes.push(`Today's rate is from ${fmtDayLabel(asOf)}: a newer one couldn't be fetched.`);
  }
  return notes.length ? `≈ ${notes.join(" ")}` : null;
}

/** What a total left out, each in its own currency: "¥14,500 · ₩50,000". Empty when nothing. */
export const notCounted = (t: HomeTotal) => [...t.uncounted].map(([cur, amt]) => fmtMoney(amt, cur)).join(" · ");

/** "Not counted: …" — amounts no source has a rate for. Null when there are none. */
export function uncountedNote(t: HomeTotal, book: RateBook): string | null {
  // Before the first answer every foreign amount is "unconverted"; that's loading, not news.
  if (!t.uncounted.size || !book.ready) return null;
  return `Not counted: ${notCounted(t)} — no exchange rate for ${t.uncounted.size === 1 ? "it" : "them"} right now.`;
}

/** The end of a row's "≈ ₪97 in ILS …" line. */
export function basisPhrase(c: Converted, currency: string): string {
  const b = c.basis;
  switch (b.kind) {
    case "day":
      return b.rateDate === b.date
        ? `at the rate of ${fmtDayLabel(b.rateDate)}`
        : `at the rate of ${fmtDayLabel(b.rateDate)} (none is published for ${fmtDayLabel(b.date)}${b.provisional ? " yet" : ""})`;
    case "today":
      return "at today's rate";
    case "approx":
      return b.why === "undated" ? "at today's rate — add a date to use that day's rate, if one is published"
        : b.why === "no-day-rate" ? `at today's rate — no day rates are published for ${b.code}`
        : b.why === "too-old" ? `at today's rate — day rates go back ${DAY_RATE_YEARS} years`
        : b.why === "pending" ? "at today's rate for now — getting that day's rate…"
        : "at today's rate — that day's rate couldn't be fetched";
    case "none":
      return `— no exchange rate for ${code(currency)} right now, so it isn't counted`;
    default:
      return "";
  }
}

/** A row's whole "≈" line: "≈ ₪97 in ILS at the rate of Tue, Dec 1", or why it isn't counted. */
export function rowHint(c: Converted, currency: string, home: string): string {
  if (c.basis.kind === "pending") return `Converting to ${home}…`;
  return c.value == null
    ? `No exchange rate for ${code(currency)} right now, so it isn't counted in the totals.`
    : `≈ ${fmtMoney(c.value, home)} in ${home} ${basisPhrase(c, currency)}`;
}

/** The server's cap on dates per request (MAX_DATES in backend/src/fx.ts). */
const MAX_DATES = 400;

/** Currencies and past dates whose day rates this trip needs. Today's rates come regardless. */
export function fxNeeds(detail: TripDetail, home: string, today: string) {
  const symbols = new Set<string>();
  const dates = new Set<string>();
  const items = [
    ...detail.expenses.map((e) => ({ currency: e.currency, date: fxDate(e) })),
    ...detail.bookings.filter((b) => b.cost != null).map((b) => ({ currency: b.currency, date: fxDate(b) })),
  ];
  // A budget in another currency is compared in that currency, so it needs that one's rate on each day too.
  const budget = detail.trip.budget ? code(detail.trip.currency) : home;
  for (const it of items) {
    const need = [code(it.currency), budget].filter((c) => c !== home && /^[A-Z]{3}$/.test(c));
    if (!need.length || !it.date || it.date >= today) continue;
    need.forEach((c) => symbols.add(c));
    dates.add(it.date);
  }
  // Past the server's cap the whole request would be refused; the newest days matter most.
  return { symbols: [...symbols].sort(), dates: [...dates].sort().slice(-MAX_DATES) };
}

// Answers kept in memory for a few minutes, so switching Expenses ↔ Bookings (they ask for the
// same thing) paints numbers at once instead of after a round trip. Memory only, on purpose:
// which days you spent money on, and in what currency, is never written to the device, and it
// is gone when the tab closes. (The rates themselves are public; nothing here is per account.)
// An answer with rates missing (a source down) is kept only briefly, so the next visit, or the
// next minute with the page open, asks again: kept for the full ten minutes, it went on
// undercounting after the rates came back.
const memo = new Map<string, { at: number; ms: number; data: FxResponse }>();
const MEMO_MS = 10 * 60_000;
const MEMO_DEGRADED_MS = 30_000;
const MEMO_MAX = 20; // every edit that adds a day or a currency makes a new key

/** Whether nothing is missing from an answer for want of a source: today's rates and the days'. */
const complete = (d: FxResponse) =>
  d.rates != null && d.latest?.status !== "unavailable" &&
  !["partial", "unavailable"].includes(d.history?.status ?? "ok");
const inFlight = new Map<string, Promise<FxResponse>>();

function fetchRates(key: string, home: string, symbols: string[], dates: string[]): Promise<FxResponse> {
  const running = inFlight.get(key);
  if (running) return running;
  // In the background: rates that can't be fetched right now mustn't put the whole app offline.
  const p = api.get<FxResponse>(`/fx/${home}?symbols=${symbols.join(",")}&dates=${dates.join(",")}`, { background: true })
    .then((data) => {
      memo.delete(key); // re-inserted at the end, so the oldest key is the first to go
      memo.set(key, { at: Date.now(), ms: complete(data) ? MEMO_MS : MEMO_DEGRADED_MS, data });
      if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value as string);
      return data;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

/** `key`: the last request settled, answered or failed (a failure keeps the older answer). */
type Held = { key: string; data: FxResponse | null; asked: ReadonlySet<string>; loading: boolean };

/**
 * The rates this trip needs. An answer that has run out (ten minutes, or half a minute for one with
 * rates missing) is asked for again within the minute while the page is in front and online, and at
 * once when it comes back to the front or online. So rates that were missing appear when their source
 * is back, and a day that ended with the page open gets its own rate.
 */
export function useRateBook(home: string, detail: TripDetail): RateBook {
  const clock = useMinuteClock();
  const { offline } = useConnection();
  const today = isoDate(clock);
  const { symbols, dates } = useMemo(() => fxNeeds(detail, home, today), [detail, home, today]);
  const key = `${home}|${symbols.join(",")}|${dates.join(",")}`;
  const fresh = (hit?: { at: number; ms: number }) => !!hit && Date.now() - hit.at < hit.ms;
  const [held, setHeld] = useState<Held>(() => {
    const hit = memo.get(key);
    // An older answer still paints while the new one loads; the "≈" line waits for the new one.
    return { key, data: hit?.data ?? null, asked: new Set(symbols), loading: !fresh(hit) };
  });

  useEffect(() => {
    const hit = memo.get(key);
    const show = (data: FxResponse) => setHeld((h) =>
      h.key === key && h.data === data && !h.loading ? h : { key, data, asked: new Set(symbols), loading: false });
    if (hit && fresh(hit)) { show(hit.data); return; }
    // Asking again, for what's on screen: only where it can be seen and can get through, and quietly
    // (nothing says "loading", and a failure leaves things as they are until the next minute).
    const again = held.key === key && !held.loading;
    if (again && (offline || document.visibilityState !== "visible")) return;
    let live = true;
    // Keep showing the numbers we have while the new ones load.
    if (!again) setHeld((h) => ({ ...h, loading: true }));
    fetchRates(key, home, symbols, dates)
      .then((data) => { if (live) show(data); })
      .catch(() => { if (live) setHeld((h) => ({ ...h, key, loading: false })); });
    return () => { live = false; };
  }, [key, clock, offline]); // `key` covers home, symbols and dates

  // A date or currency added a moment ago is loading from this render on, not from the effect's:
  // otherwise the frame in between calls its day rate "couldn't be fetched".
  const loading = held.loading || held.key !== key;
  // Rates for another home currency (it was just changed) would convert into the wrong money.
  const data = held.data?.base === home ? held.data : null;
  return { home, today, data, asked: held.asked, loading, ready: data !== null || !loading };
}
