import { useEffect, useState, useSyncExternalStore } from "react";

/**
 * Whether TripPlanner can be reached right now, and whether what's on screen is the copy the
 * service worker keeps for the road (public/sw.js). Two separate facts, because they end at
 * different moments:
 *
 * - `offline`: the network is unreachable right now. Set by a request that got no answer from
 *   TripPlanner, cleared by the next one that did.
 * - `copyFrom`: data on screen came from the copy, and when the copy of what it shows was saved:
 *   the open trip's, else the trip list's (the notice states this age). It is NOT cleared by some
 *   other request answering: only once the trip list, the open trip and who is signed in have
 *   been read live again (App calls fresh()). Until then Plan and Overview stay read-only, since
 *   an edit would be made on data that may be old and saved over newer changes.
 *
 * Both come from what requests actually did, never from navigator.onLine, which stays true on a
 * hotel Wi-Fi login page and on one bar.
 */
export type Connection = {
  offline: boolean;
  /** While offline: the status something answered with in TripPlanner's place (302 for any
   *  redirect), null if nothing did. */
  status: number | null;
  copyFrom: number | null;
  /** Bumped when something that needs the network was tried while it can't work: nothing sent. */
  nudge: number;
  /** Bumped when a change was sent and no answer came back: it may or may not have been saved. */
  unsure: number;
  /** Bumped when something added again after no answer turned out to be there since the first time. */
  addedBefore: number;
};

/** What a read from the copy shows, for the age the notice states (ReadOpts.shows in api.ts). */
export type Shown = "trip" | "list";

let state: Connection = { offline: false, status: null, copyFrom: null, nudge: 0, unsure: 0, addedBefore: 0 };
// When the copies of what's on screen were saved. Who is signed in, the app's start-up check and a
// day's or place's read come from the copy too, but they aren't what the notice dates: the oldest
// of everything read used to make a trip saved just now say "saved 3 days ago" after a look at an
// old day's review. Until the list or the trip is dated, such a read still sets copyFrom (with its
// own age), so the app is read-only whenever anything on screen came from the copy.
let ages: Partial<Record<Shown, number>> = {};
const listeners = new Set<() => void>();
function set(next: Partial<Connection>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

/** Whether a plain 400 was traced to this site's cookies (probeServer). */
let cookies400 = false;
/** Why, as far as it's known: a failure that can't say (an older worker's copy) leaves it as it was. */
const known = (status?: number | null) =>
  status === undefined ? state.status : status === 400 && cookies400 ? 431 : status;

export const connection = {
  get: () => state,
  subscribe(l: () => void) {
    listeners.add(l);
    return () => { listeners.delete(l); };
  },
  /** An answer from TripPlanner itself, even an error: the network works. The copy stays. */
  live() {
    cookies400 = false;
    if (state.offline) set({ offline: false, status: null });
  },
  /** An answer from the copy saved at `savedAt` (only given when the network failed or crawled). */
  copy(savedAt: number, shows?: Shown, status?: number | null) {
    if (shows) ages = { ...ages, [shows]: savedAt };
    set({ offline: true, status: known(status), copyFrom: ages.trip ?? ages.list ?? state.copyFrom ?? savedAt });
  },
  /** The trip now open has no copy on this phone: the notice dates the trip list's instead. */
  tripNotKept() {
    if (ages.trip == null) return;
    ages = { list: ages.list };
    if (ages.list != null) set({ copyFrom: ages.list });
  },
  /** No answer from TripPlanner: something else answered (its status), or nothing did (null). */
  unreachable(status?: number | null) {
    const next = known(status);
    if (!state.offline || state.status !== next) set({ offline: true, status: next });
  },
  /** The trip list, the open trip and who is signed in were just read live: nothing is a copy. */
  fresh() {
    ages = {};
    if (state.copyFrom != null) set({ copyFrom: null });
  },
  /** A control that needs the network was used while it can't work: the notice says why. */
  blocked() { set({ nudge: state.nudge + 1 }); },
  /** A change went out and no answer came back: the notice says to check, not that nothing changed. */
  unsure() { set({ unsure: state.unsure + 1 }); },
  /** Something added again was there since the first time (add in api.ts): nothing was added now. */
  addedBefore() { set({ addedBefore: state.addedBefore + 1 }); },
};

export function useConnection(): Connection {
  return useSyncExternalStore(connection.subscribe, connection.get);
}

/**
 * What stands between this phone and TripPlanner, for the words people see.
 * - "offline": nothing answered. No signal, or a server that is off with nothing in front of it.
 * - "down": something in front of TripPlanner answered with an error, so the phone is online: a
 *   proxy's 502 while the server restarts, a tunnel's 530, a bare 404 while a container is replaced.
 * - "gate": a sign-in or block page (401, 403, 407), or some other page altogether. A page load
 *   shows it (shownAsIs in sw.js), so reloading is what helps; asking again never does.
 * - "cookies": a 431. The request's headers are too big, and only this site's cookies can be. They
 *   come from something else at the same address (TripPlanner's own is 70 bytes), and nothing but
 *   clearing them helps: the page can't see or drop cookies a server marked HttpOnly.
 */
export type Blocker = "offline" | "down" | "gate" | "cookies";
/** The status to report for an answer that isn't TripPlanner's: a redirect that wasn't followed has none. */
export const statusOf = (res: Response) => res.status || 302;
export function blocker({ status }: Pick<Connection, "status">): Blocker {
  if (status == null) return "offline";
  if (status === 431) return "cookies";
  return status < 400 || [401, 403, 407].includes(status) ? "gate" : "down";
}

/** Plan and Overview take no edits: offline, or showing the copy (see Connection). */
export function readOnly(c: Connection = state): boolean {
  return c.offline || c.copyFrom != null;
}

/**
 * What a page reads by itself: as it opens, when `also` changes, and again once the line is back after a gap. Read
 * just once and lost, it left the page empty until it was opened again. Lost while everything else gets through, the
 * app isn't offline and no gap ever ends, so then it's read again after a while.
 */
export function useRead(read: () => Promise<unknown>, also?: unknown) {
  const ro = readOnly(useConnection());
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (ro) return;
    let [timer, closed] = [0, false];
    read().catch((e) => {
      if (e instanceof OfflineError && !closed) timer = window.setTimeout(() => setAgain((n) => n + 1), 20_000);
    });
    return () => { closed = true; window.clearTimeout(timer); };
  }, [ro, also, again]);
}

/**
 * Thrown by api.ts when a request couldn't reach TripPlanner. The message is the one people see.
 * `sent`: true for a change that went out with no answer back, which the server may still have
 * saved (a reply lost on one bar); false for one refused before sending because the app knew it was
 * offline, or turned away before it got to TripPlanner (a sign-in page, a 431): only of those is
 * "nothing changed" true; not set for a read.
 */
export class OfflineError extends Error {
  readonly offline = true;
  constructor(message: string, readonly sent?: boolean) {
    super(message);
    this.name = "OfflineError";
  }
}

/** TripPlanner's own answers are JSON, errors included; a proxy's or a Wi-Fi login page's aren't. */
export function isJson(res: Response): boolean {
  return (res.headers.get("content-type") || "").includes("json");
}

/** The cache sw.js keeps the copy in. Keep the two in step. */
export const OFFLINE_CACHE = "tripplanner-data-v1";

/**
 * Forget the copy on this device. The worker does the same when it sees a logout, a successful
 * login, a 401, a signed-out /auth/me or another account; this covers a page it doesn't control.
 */
export async function clearOfflineCopy(): Promise<void> {
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: "tp-wipe" });
    if ("caches" in window) await caches.delete(OFFLINE_CACHE);
  } catch { /* storage blocked: nothing was kept either */ }
}

let probing: Promise<boolean> | null = null;

/**
 * The one question behind every "is TripPlanner there?": did GET /api/health answer its JSON
 * within 5 s? It needs no session and the service worker never answers for it. Anything else (no
 * answer, a proxy's 502 page, a captive portal's login page) is unreachable. The answer goes into
 * the store, so asking it is a foreground act: the Retry button, a page whose file didn't load.
 */
export function probeServer(): Promise<boolean> {
  return (probing ??= (async () => {
    const stop = new AbortController();
    const timer = window.setTimeout(() => stop.abort(), 5000);
    const ask = (init?: RequestInit) =>
      fetch("/api/health", { cache: "no-store", redirect: "manual", signal: stop.signal, ...init });
    try {
      const res = await ask();
      const up = res.ok && isJson(res);
      if (up) { connection.live(); return true; }
      // nginx refuses oversized cookies with a plain 400, which could mean much else. The same
      // question without cookies tells: if that one gets past, it's the cookies.
      cookies400 = res.status === 400
        && await ask({ credentials: "omit" }).then((r) => r.status !== 400, () => false);
      connection.unreachable(statusOf(res));
      return false;
    } catch {
      connection.unreachable(null);
      return false;
    } finally {
      window.clearTimeout(timer);
      probing = null;
    }
  })());
}
