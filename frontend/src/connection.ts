import { useSyncExternalStore } from "react";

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

let state: Connection = { offline: false, copyFrom: null, nudge: 0, unsure: 0, addedBefore: 0 };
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

export const connection = {
  get: () => state,
  subscribe(l: () => void) {
    listeners.add(l);
    return () => { listeners.delete(l); };
  },
  /** An answer from TripPlanner itself, even an error: the network works. The copy stays. */
  live() { if (state.offline) set({ offline: false }); },
  /** An answer from the copy saved at `savedAt` (only given when the network failed or crawled). */
  copy(savedAt: number, shows?: Shown) {
    if (shows) ages = { ...ages, [shows]: savedAt };
    set({ offline: true, copyFrom: ages.trip ?? ages.list ?? state.copyFrom ?? savedAt });
  },
  /** The trip now open has no copy on this phone: the notice dates the trip list's instead. */
  tripNotKept() {
    if (ages.trip == null) return;
    ages = { list: ages.list };
    if (ages.list != null) set({ copyFrom: ages.list });
  },
  /** No answer from TripPlanner: the fetch failed, something else answered, or no copy was kept. */
  unreachable() { if (!state.offline) set({ offline: true }); },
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

/** Plan and Overview take no edits: offline, or showing the copy (see Connection). */
export function readOnly(c: Connection = state): boolean {
  return c.offline || c.copyFrom != null;
}

/**
 * Thrown by api.ts when a request couldn't reach TripPlanner. The message is the one people see.
 * `sent`: true for a change that went out with no answer back, which the server may still have
 * saved (a reply lost on one bar); false for one refused before sending because the app knew it was
 * offline, the only one of which "nothing changed" is true; not set for a read.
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
    try {
      const res = await fetch("/api/health", { cache: "no-store", signal: stop.signal });
      const up = res.ok && isJson(res);
      if (up) connection.live(); else connection.unreachable();
      return up;
    } catch {
      connection.unreachable();
      return false;
    } finally {
      window.clearTimeout(timer);
      probing = null;
    }
  })());
}
