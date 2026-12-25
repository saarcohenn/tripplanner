import { clearOfflineCopy, connection, isJson, OfflineError, probeServer, readOnly, statusOf, type Shown } from "./connection";

export type ReadOpts = {
  /**
   * Part of app start (the sign-in check, the trip list and the open trip). On a weak signal the
   * service worker answers these from its copy after 3 s instead of leaving a blank screen; every
   * other read waits for the network, so a re-read after an edit never gets an older copy.
   */
  boot?: boolean;
  /**
   * Nobody is waiting on it (the notifications poll, a day's chat history, exchange rates): its
   * failing doesn't put the whole app in the offline state, which would lock the page in use. The
   * copy is no answer to it: what's on screen is newer.
   */
  background?: boolean;
  /** What this read puts on screen (the open trip, the trip list): from the copy, the notice dates it. */
  shows?: Shown;
  /**
   * True once nobody wants the answer any more (another trip was picked while it was out). Then
   * how it ends says nothing about the connection: arriving late, a failure or the copy put the
   * app back offline over the live trip on screen. The request still goes through the worker.
   */
  abandoned?: () => boolean;
  /** Aborted, it counts as no answer. */
  signal?: AbortSignal;
};

/**
 * An answer's data, and when it was saved if it came from the copy kept for the road (else null).
 * `replayed`: the server had already done this under the same key (see add).
 */
export type Read<T> = { data: T; savedAt: number | null; replayed?: boolean };
export type SendOpts = ReadOpts & {
  /** What `add` goes by. */
  key?: string;
  /** Let it finish when the app is closed under it (a plan's save). Ignored when it's too big for that. */
  keepalive?: boolean;
};

/** A change that went out and got no answer. */
const UNSURE = "No answer from TripPlanner, so this change may not have been saved. Check it once TripPlanner answers again.";

/** When the last change that worked set out. */
let changed = 0;
export const lastChange = () => changed;

/** Counts who signs in and out here. */
let session = 0;
export const newSession = () => { session++; };
export const thisSession = () => session;

const unauthorized = new Set<() => void>();
/** Called when the server says the session is gone (a 401): App shows the login screen. */
export function onUnauthorized(fn: () => void): () => void {
  unauthorized.add(fn);
  return () => { unauthorized.delete(fn); };
}

async function http<T>(method: string, url: string, body?: unknown, opts: SendOpts = {}): Promise<Read<T>> {
  const [sent, mine] = [Date.now(), session];
  // A change is refused before anything is sent when the app knows it can't get through: the phone
  // says it has no network, or TripPlanner wasn't answering and still isn't (asked again first,
  // since the connection may be back). Only then is "nothing changed" true. A change sent with no
  // answer back may have been saved all the same (a reply lost on one bar), so it says to check.
  if (method !== "GET" && (navigator.onLine === false || (connection.get().offline && !(await probeServer())))) {
    connection.unreachable(navigator.onLine === false ? null : undefined);
    throw new OfflineError("TripPlanner can't be reached, so nothing was changed.", false);
  }
  // `status`: what answered in TripPlanner's place, null if nothing did, undefined if that isn't known.
  const unreachable = (status?: number | null) => {
    if (!opts.background && !opts.abandoned?.() && mine === session) connection.unreachable(status);
    if (method === "GET") return new OfflineError("TripPlanner can't be reached, and this isn't saved on this phone yet.");
    // Turned away with a redirect or a 4xx (a sign-in, cookies too big), it never got to TripPlanner.
    if (status && status >= 300 && status < 500) return new OfflineError("TripPlanner can't be reached, so nothing was changed.", false);
    return new OfflineError(UNSURE, true);
  };
  const text = body ? JSON.stringify(body) : undefined;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        ...(body ? { "content-type": "application/json" } : {}),
        ...(opts.boot ? { "x-tp-boot": "1" } : {}),
        ...(opts.key ? { "Idempotency-Key": opts.key } : {}),
      },
      body: text,
      // A browser refuses to send more than 64 kB this way, counted in bytes: Hebrew takes two each.
      keepalive: !!opts.keepalive && !!text && new Blob([text]).size < 60_000,
      signal: opts.signal,
      // TripPlanner never redirects these, so a redirect is a sign-in page in the way. Followed to
      // another address, it would fail exactly like no signal.
      redirect: "manual",
    });
  } catch {
    // fetch rejects only when no answer came back at all ("Load failed" on iOS).
    throw unreachable(null);
  }
  // Sent before somebody signed in or out here, it isn't for whoever is here now. A change that was stuck on
  // the line until its session was over got a 401, and that signed out the next person.
  if (mine !== session) throw Object.assign(new Error("Signed out meanwhile."), { status: 401 });
  // A body too big is refused by whatever sits in front with a limit (a proxy answers in HTML), and
  // no connection would ever get it through: an error, not offline.
  if (res.status === 413 && !isJson(res)) throw Object.assign(new Error("That's too big to send."), { status: 413 });
  // TripPlanner answers in JSON, errors included (an LLM failure is a 502 JSON, a normal error).
  // Anything else, whatever its status, came from something in between: a proxy's 502 page while
  // the server restarts, a Wi-Fi login page, an auth proxy's HTML 401. Or the worker had no copy.
  // When the worker stands in itself, it passes on what had answered ("none": nothing; an older
  // worker doesn't say).
  const instead = res.headers.get("x-tp-instead");
  const why = instead == null ? undefined : Number(instead) || null;
  if (res.headers.has("x-tp-offline")) throw unreachable(why);
  if (!isJson(res)) throw unreachable(statusOf(res));
  const savedAt = res.headers.has("x-tp-copy") ? Date.parse(res.headers.get("x-tp-saved-at") || "") || 0 : null;
  if (opts.abandoned?.()) {
    // Let go of (see ReadOpts.abandoned): what the app knows about the connection stays as it is.
  } else if (savedAt != null && opts.background) {
    throw unreachable(why);
  } else if (savedAt != null) {
    connection.copy(savedAt, opts.shows, why);
    // The copy stood in for a start-up read that failed or crawled. If TripPlanner answers its
    // health check, only that read was slow: the app catches up now (App), not at the next retry,
    // instead of saying "Offline" for 20 s while every other request worked.
    if (opts.boot) void probeServer();
  } else connection.live();
  // A 401 from /auth/* is a wrong password, not an ended session.
  if (res.status === 401 && !url.startsWith("/api/auth/")) {
    await clearOfflineCopy();
    unauthorized.forEach((fn) => fn());
  }
  const data = await res.json().catch(() => {
    // The connection died half-way through the answer, which is no answer: taken for an empty one,
    // it crashed the page that had asked for the trip.
    throw unreachable(null);
  });
  // With its status, so a caller can tell a trip that is gone (403/404) from any other error, and
  // what else it said (a plan's save made on an older version gets the newer one back).
  if (!res.ok) throw Object.assign(new Error((data as any).error || `${method} ${url} failed (${res.status})`), { status: res.status, body: data });
  if (method !== "GET") changed = sent;
  return { data: data as T, savedAt, replayed: res.headers.has("idempotency-replayed") };
}

/**
 * A read nobody asked for: after a save, back from the background, when somebody else saved or the AI is
 * done. The first one after a phone wakes is often lost, and taken for "Offline" that locked the page in
 * use for 20 s. So it's given a moment, and then TripPlanner is asked whether it's there. If it is, the
 * read goes once more; if not, that is what tells the app. A read that hangs is given up, since the next
 * ones may be waiting for it.
 */
export async function quietly<T>(read: (opts: ReadOpts) => Promise<T>): Promise<T> {
  const within = async (ms: number) => {
    const stop = new AbortController();
    const timer = window.setTimeout(() => stop.abort(), ms);
    try { return await read({ background: true, signal: stop.signal }); } finally { window.clearTimeout(timer); }
  };
  try {
    return await within(15_000);
  } catch (e) {
    if (!(e instanceof OfflineError)) throw e;
    await new Promise((r) => window.setTimeout(r, 3000));
    if (await probeServer()) return within(60_000);
    throw e;
  }
}

/**
 * Something being added (`answer`), or whose adding got no answer: the key it goes by, when it was
 * last sent, and a way to give up on that attempt. In memory only.
 */
type Adding = { key: string; at: number; unsure?: boolean; answer?: Promise<Read<any>>; stop?: AbortController };
/** By address and contents: the same thing sent again is the same adding. */
const adding = new Map<string, Adding>();
/** `quiet`: no notice when a repeat turns out to be there already, for what nobody meant to add a
    second time (a chat message, the places of a day on offer). */
type AddOpts = { quiet?: boolean };
export const newKey = () => [...crypto.getRandomValues(new Uint32Array(4))].map((n) => n.toString(36)).join("-");

/**
 * A post that adds something (an expense, a trip, an import), added once whatever the signal does.
 * It goes out under a key, and the server adds a thing it already has under that key only once
 * (once.ts there: the two lists of routes go together). So:
 *
 * - Tapped twice while the first is on its way, or just after: it is the first one, and both get its
 *   answer. After 10 s without an answer that connection is probably dead: another tap then sends it
 *   again on a new one.
 * - No answer, or a 5xx (which a proxy can send in the server's name): it may have been added all
 *   the same. The same thing within the hour goes out under the same key, so if it was, it isn't
 *   added again, and the app says so: a second one may have been what was wanted.
 * - Any other answer: the key is done with. The same thing on purpose is a new one.
 *
 * Not for a post whose meaning isn't all in its body ("test the connection", "fetch what's
 * missing"): asked again, that is a new question.
 */
function add<T>(url: string, body: unknown, { quiet }: AddOpts = {}): Promise<Read<T>> {
  const now = Date.now();
  for (const [what, a] of adding) if (!a.answer && now - a.at > 3_600_000) adding.delete(what);
  const what = `${url} ${JSON.stringify(body)}`;
  const before = adding.get(what);
  if (before?.answer) {
    if (now - before.at > 10_000) { before.at = now; before.stop?.abort(); }
    return before.answer;
  }
  const mine: Adding = { key: before?.key ?? newKey(), at: now, unsure: before?.unsure };
  adding.set(what, mine);
  const send = async (): Promise<Read<T>> => {
    const stop = (mine.stop = new AbortController());
    try {
      return await http<T>("POST", `/api${url}`, body, { key: mine.key, signal: stop.signal, abandoned: () => stop.signal.aborted });
    } catch (e) {
      if (e instanceof OfflineError && e.sent) mine.unsure = true;
      if (stop.signal.aborted) return send();
      // Refused before it was sent: that says nothing about the time before, which may be there.
      throw mine.unsure && e instanceof OfflineError && !e.sent ? new OfflineError(UNSURE, true) : e;
    }
  };
  return (mine.answer = send().then((r) => {
    // Kept a moment longer: a second tap can land after the answer but before the form is empty.
    window.setTimeout(() => adding.delete(what), 500);
    // Said only to someone who tried again, not when the browser repeated the request by itself.
    if (before && r.replayed && !quiet) connection.addedBefore();
    return r;
  }, (e) => {
    if (e.status < 500) adding.delete(what);
    else mine.answer = undefined;
    throw e;
  }));
}

export const api = {
  get: <T>(url: string, opts?: ReadOpts) => http<T>("GET", `/api${url}`, undefined, opts).then((r) => r.data),
  /** api.get that also says whether the answer was the copy (see Read). */
  read: <T>(url: string, opts?: ReadOpts) => http<T>("GET", `/api${url}`, undefined, opts),
  /** A post that adds something: once, however often it is tapped or sent again (see add). */
  add: <T>(url: string, body: unknown, opts?: AddOpts) => add<T>(url, body, opts).then((r) => r.data),
  post: <T>(url: string, body?: unknown) => http<T>("POST", `/api${url}`, body).then((r) => r.data),
  put: <T>(url: string, body?: unknown, opts?: SendOpts) => http<T>("PUT", `/api${url}`, body, opts).then((r) => r.data),
  del: <T>(url: string) => http<T>("DELETE", `/api${url}`).then((r) => {
    // What was deleted may be what got no answer when it was added: added again, it is a new one.
    for (const [what, a] of adding) if (!a.answer) adding.delete(what);
    return r.data;
  }),
};

/** A read nobody asked for that comes with opening a page, a day or a stop: losing it mustn't close the day being
 *  edited. Offline, the copy will do, and once the app is live again, how it ends says nothing about that: lost, it
 *  goes out once more. */
export async function peek<T>(url: string): Promise<T> {
  if (readOnly()) {
    try {
      return await api.get<T>(url, { abandoned: () => !readOnly() });
    } catch (e) {
      if (readOnly() || !(e instanceof OfflineError)) throw e;
    }
  }
  return quietly((opts) => api.get<T>(url, opts));
}

export function gmapsLink(p: { gmaps_url?: string; lat: number | null; lng: number | null; name: string }) {
  if (p.gmaps_url) return p.gmaps_url;
  if (p.lat != null && p.lng != null)
    return `https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lng}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.name)}`;
}

/** Parse coordinates out of a pasted Google Maps URL. */
export function parseGmapsUrl(url: string): { lat: number; lng: number } | null {
  const at = url.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (at) return { lat: parseFloat(at[1]), lng: parseFloat(at[2]) };
  const q = url.match(/[?&]q(?:uery)?=(-?\d+\.\d+)(?:%2C|,)(-?\d+\.\d+)/);
  if (q) return { lat: parseFloat(q[1]), lng: parseFloat(q[2]) };
  const bang = url.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  if (bang) return { lat: parseFloat(bang[1]), lng: parseFloat(bang[2]) };
  return null;
}
