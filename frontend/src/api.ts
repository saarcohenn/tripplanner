import { clearOfflineCopy, connection, isJson, OfflineError, probeServer, type Shown } from "./connection";

export type ReadOpts = {
  /**
   * Part of app start (the sign-in check, the trip list and the open trip). On a weak signal the
   * service worker answers these from its copy after 3 s instead of leaving a blank screen; every
   * other read waits for the network, so a re-read after an edit never gets an older copy.
   */
  boot?: boolean;
  /**
   * Nobody is waiting on it (the notifications poll, a day's chat history, exchange rates): its
   * failing doesn't put the whole app in the offline state, which would lock the page in use.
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
};

/** A read's data, and when it was saved if it came from the copy kept for the road (else null). */
export type Read<T> = { data: T; savedAt: number | null };

const unauthorized = new Set<() => void>();
/** Called when the server says the session is gone (a 401): App shows the login screen. */
export function onUnauthorized(fn: () => void): () => void {
  unauthorized.add(fn);
  return () => { unauthorized.delete(fn); };
}

async function http<T>(method: string, url: string, body?: unknown, opts: ReadOpts = {}): Promise<Read<T>> {
  // A change is refused before anything is sent when the app knows it can't get through: the phone
  // says it has no network, or TripPlanner wasn't answering and still isn't (asked again first,
  // since the connection may be back). Only then is "nothing changed" true. A change sent with no
  // answer back may have been saved all the same (a reply lost on one bar), so it says to check.
  if (method !== "GET" && (navigator.onLine === false || (connection.get().offline && !(await probeServer())))) {
    connection.unreachable();
    throw new OfflineError("You're offline, so nothing was changed. Try again when you have signal.");
  }
  const unreachable = () => {
    if (!opts.background && !opts.abandoned?.()) connection.unreachable();
    return method === "GET"
      ? new OfflineError("You're offline, and this isn't saved on this phone yet.")
      : new OfflineError("No answer from TripPlanner, so this change may not have been saved. Check it once you're back online.", true);
  };
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        ...(body ? { "content-type": "application/json" } : {}),
        ...(opts.boot ? { "x-tp-boot": "1" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    // fetch rejects only when no answer came back at all ("Load failed" on iOS).
    throw unreachable();
  }
  // A body too big is refused by whatever sits in front with a limit (a proxy answers in HTML), and
  // no connection would ever get it through: an error, not offline.
  if (res.status === 413 && !isJson(res)) throw Object.assign(new Error("That's too big to send."), { status: 413 });
  // TripPlanner answers in JSON, errors included (an LLM failure is a 502 JSON, a normal error).
  // Anything else, whatever its status, came from something in between: a proxy's 502 page while
  // the server restarts, a Wi-Fi login page, an auth proxy's HTML 401. Or the worker had no copy.
  if (res.headers.has("x-tp-offline") || !isJson(res)) throw unreachable();
  const savedAt = res.headers.has("x-tp-copy") ? Date.parse(res.headers.get("x-tp-saved-at") || "") || 0 : null;
  if (opts.abandoned?.()) {
    // Let go of (see ReadOpts.abandoned): what the app knows about the connection stays as it is.
  } else if (savedAt != null) {
    connection.copy(savedAt, opts.shows);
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
  const data = await res.json().catch(() => ({}));
  // With its status, so a caller can tell a trip that is gone (403/404) from any other error.
  if (!res.ok) throw Object.assign(new Error((data as any).error || `${method} ${url} failed (${res.status})`), { status: res.status });
  return { data: data as T, savedAt };
}

export const api = {
  get: <T>(url: string, opts?: ReadOpts) => http<T>("GET", `/api${url}`, undefined, opts).then((r) => r.data),
  /** api.get that also says whether the answer was the copy (see Read). */
  read: <T>(url: string, opts?: ReadOpts) => http<T>("GET", `/api${url}`, undefined, opts),
  post: <T>(url: string, body?: unknown) => http<T>("POST", `/api${url}`, body).then((r) => r.data),
  put: <T>(url: string, body?: unknown) => http<T>("PUT", `/api${url}`, body).then((r) => r.data),
  del: <T>(url: string) => http<T>("DELETE", `/api${url}`).then((r) => r.data),
};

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
