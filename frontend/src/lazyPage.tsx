import { lazy, type ComponentType } from "react";

/**
 * A page loaded on demand: its code is a separate file the phone downloads when the page is
 * first opened, or earlier through preload() (in the background, or when a finger touches its
 * tab). Once loaded, the page renders directly rather than through React.lazy, so a preloaded
 * page appears in the frame the tab is tapped instead of flashing the loading state.
 */
export type LazyPage<P> = ComponentType<P> & { preload: () => Promise<void> };

/** A page's code that couldn't be fetched. ErrorBoundary checks the name and shows a notice. */
export class ChunkLoadError extends Error {
  name = "ChunkLoadError";
}

// Set by checkServer(): the phone has signal, but TripPlanner didn't answer (a restart mid-deploy,
// a home server switched off, Wi-Fi without internet).
let unreachable = false;

/**
 * The one place that decides "this phone is offline" for a failed page download, so the
 * automatic reload and the notice's wording always agree. A failed fetch can't tell an offline
 * phone from a deploy that replaced the file, so this takes the browser's flag, or a server that
 * didn't answer the last check.
 */
export function looksOffline(): boolean {
  return navigator.onLine === false || unreachable;
}

/**
 * Asks the server whether it's up. /api/health is tiny, needs no session, and the service worker
 * never answers for it. Anything but its JSON (a proxy's 502 page, a captive portal's login page,
 * no answer within 5 s) counts as unreachable.
 */
async function checkServer(): Promise<void> {
  const stop = new AbortController();
  const timer = window.setTimeout(() => stop.abort(), 5000);
  try {
    const res = await fetch("/api/health", { cache: "no-store", signal: stop.signal });
    unreachable = !(res.ok && (res.headers.get("content-type") || "").includes("json"));
  } catch {
    unreachable = true;
  } finally {
    window.clearTimeout(timer);
  }
}

const RELOADED = "chunkReloaded:";

/**
 * A page's file failing to load while the server is up almost always means a deploy replaced
 * it: every release renames most files. Reload once to get the new index.html; the URL hash keeps
 * the page and App keeps the trip. Never offline or while the server isn't answering (the reload
 * would swap the working app for an error page or the login screen). Never twice for the same
 * page until it has loaded, however long the reload takes, so a file missing for good can't loop.
 * And never without sessionStorage, which holds that record. Every other case falls through to
 * ErrorBoundary's notice and its Reload button.
 */
async function recover(err: unknown, reloadKey?: string): Promise<never> {
  if (navigator.onLine !== false) await checkServer();
  if (reloadKey && !looksOffline()) {
    try {
      if (!sessionStorage.getItem(RELOADED + reloadKey)) {
        sessionStorage.setItem(RELOADED + reloadKey, "1");
        window.location.reload();
        return new Promise<never>(() => {}); // keep the loading state up until the reload lands
      }
    } catch { /* storage blocked: no loop guard, so no automatic reload */ }
  }
  throw new ChunkLoadError("This page's code couldn't be loaded.", { cause: err });
}

/**
 * reloadKey names the page for the one automatic reload (see recover). Leave it out for part of
 * a page, like the day map: reloading from inside Plan could drop an edit that isn't saved yet,
 * and the part's own fallback says what happened.
 */
export function lazyPage<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
  reloadKey?: string,
): LazyPage<P> {
  let loaded: ComponentType<P> | undefined;
  let inflight: Promise<void> | undefined;
  let failed = false;
  // React keeps a failed lazy failed, which is what stops a missing file from retrying in a loop
  // as it re-renders. So a new attempt (a tap, the warm-up, reopening the map) gets a fresh one;
  // rendering never starts an attempt.
  const attempt = () => lazy(() => preload().then(() => ({ default: loaded! }), (err) => {
    failed = true;
    return recover(err, reloadKey);
  }));
  let Lazy = attempt();
  // A failed load clears the promise, so the next attempt retries.
  function preload(): Promise<void> {
    if (failed && !inflight) { failed = false; Lazy = attempt(); }
    return (inflight ??= load().then(
      (m) => {
        loaded = m.default;
        // It loaded, so a later deploy may reload for it once again.
        try { if (reloadKey) sessionStorage.removeItem(RELOADED + reloadKey); } catch { /* blocked */ }
      },
      (err) => { inflight = undefined; throw err; },
    ));
  }
  function Page(props: P) {
    // Safe to switch: a page that suspended is mounted afresh once its code arrives, so one
    // mount never sees both components.
    const C = (loaded ?? Lazy) as ComponentType<P>;
    return <C {...props} />;
  }
  return Object.assign(Page, { preload });
}
