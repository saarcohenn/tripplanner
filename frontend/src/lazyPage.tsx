import { lazy, type ComponentType } from "react";
import { connection, probeServer } from "./connection";
import { plans } from "./planStore";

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

/**
 * The one place that decides "this phone is offline" for a failed page download, so the
 * automatic reload and the notice's wording always agree. A failed fetch can't tell an offline
 * phone from a deploy that replaced the file, so this takes the browser's flag, or the app's own
 * offline state (connection.ts): the phone may have signal while TripPlanner doesn't answer (a
 * restart mid-deploy, a home server switched off, Wi-Fi without internet).
 */
export function looksOffline(): boolean {
  return navigator.onLine === false || connection.get().offline;
}

const RELOADED = "chunkReloaded:";

/**
 * A page's file failing to load while the server is up almost always means a deploy replaced
 * it: every release renames most files. Reload once to get the new index.html; the URL hash keeps
 * the page and App keeps the trip. Never offline or while the server isn't answering (the reload
 * would swap the working app for an error page or the login screen). Never twice for the same
 * page until it has loaded, however long the reload takes, so a file missing for good can't loop.
 * And never without sessionStorage, which holds that record, or over a change to the plan that
 * isn't saved yet: it would go with the page. Every other case falls through to ErrorBoundary's
 * notice and its Reload button.
 */
async function recover(err: unknown, reloadKey?: string): Promise<never> {
  if (navigator.onLine !== false) await probeServer();
  if (reloadKey && !looksOffline() && (await plans.settled())) {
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
  // as it re-renders. So a new attempt (a tap, the warm-up, the map's own retry, a page App's
  // connection gate lets through once the server answers) gets a fresh one; a re-render never
  // starts an attempt.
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
