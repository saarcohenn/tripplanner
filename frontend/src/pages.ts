import { lazyPage } from "./lazyPage";

// Every page except Overview, each in its own file. Overview is the first screen, so it ships
// in the main bundle (with what it shares with the other pages) and never waits on a download.
// The second argument is the tab name, which the one automatic reload is recorded under.
export const PlacesTab = lazyPage(() => import("./components/PlacesTab"), "Places");
export const PlanTab = lazyPage(() => import("./components/PlanTab"), "Plan");
export const TodosTab = lazyPage(() => import("./components/TodosTab"), "Todos");
export const BookingsTab = lazyPage(() => import("./components/BookingsTab"), "Bookings");
export const ExpensesTab = lazyPage(() => import("./components/ExpensesTab"), "Expenses");
export const ImportTab = lazyPage(() => import("./components/ImportTab"), "Import");
export const RoomsTab = lazyPage(() => import("./components/RoomsTab"), "Sharing");
export const ProfileTab = lazyPage(() => import("./components/ProfileTab"), "Profile");
export const SettingsTab = lazyPage(() => import("./components/SettingsTab"), "Settings");

/**
 * By tab name, as App and the URL hash spell it (the Sharing tab is RoomsTab). A Map, because the
 * name can come from the URL: a plain object would hand back its prototype's toString for #toString.
 */
const PRELOAD = new Map<string, () => Promise<void>>([
  ["Places", PlacesTab.preload], ["Plan", PlanTab.preload], ["Todos", TodosTab.preload],
  ["Bookings", BookingsTab.preload], ["Expenses", ExpensesTab.preload], ["Import", ImportTab.preload],
  ["Sharing", RoomsTab.preload], ["Profile", ProfileTab.preload], ["Settings", SettingsTab.preload],
]);

/** Pages the phone must have even if they were never opened (Overview is in the main bundle). */
export const OFFLINE_PAGES = ["Plan"] as const;

/** Start downloading a page's code. A failure is ignored here; opening the page reports it. */
export function preloadPage(tab: string): void {
  PRELOAD.get(tab)?.().catch(() => {});
}

let updateCheck: Promise<void> | null = null;

/**
 * Resolves once the newest service worker controls the page (or after a timeout), so the files
 * fetched next go through it and land in the cache it keeps. Any controller isn't enough: on the
 * first launch after an update, the previous release's worker still controls the page while the
 * new one installs, and whatever it stores goes into the cache the new one deletes on taking
 * over. So this asks the registration once whether a newer worker is out (every caller waits for
 * that one answer, which can take a second or two), and while one is installing or waiting, or
 * the page isn't controlled by the active one, waits for the handover.
 */
export function whenControlled(timeoutMs = 10_000): Promise<void> {
  const sw = navigator.serviceWorker;
  if (!sw) return Promise.resolve();
  let stopped = false;
  const handedOver = (async () => {
    const reg = await sw.ready;
    // Offline, or no newer worker: carry on.
    await (updateCheck ??= reg.update().then(() => {}, () => {}));
    while (!stopped && (reg.installing || reg.waiting || !sw.controller || sw.controller !== reg.active)) {
      await nextChange(sw, reg);
    }
  })();
  const timeout = new Promise<void>((resolve) => window.setTimeout(resolve, timeoutMs));
  return Promise.race([handedOver, timeout]).finally(() => { stopped = true; });
}

/** The next handover, or a step of the worker on its way in (an install that fails ends it). */
function nextChange(sw: ServiceWorkerContainer, reg: ServiceWorkerRegistration): Promise<void> {
  return new Promise((resolve) => {
    const incoming = reg.installing || reg.waiting;
    const done = () => {
      window.clearTimeout(poll);
      sw.removeEventListener("controllerchange", done);
      reg.removeEventListener("updatefound", done);
      incoming?.removeEventListener("statechange", done);
      resolve();
    };
    const poll = window.setTimeout(done, 1000);
    sw.addEventListener("controllerchange", done);
    reg.addEventListener("updatefound", done);
    incoming?.addEventListener("statechange", done);
  });
}

let warmUrls: string[] = [];
let warmOnHandover = false;
let persistAsked = false;

/**
 * Ask the service worker to keep a copy of these reads for the road (it fetches only those it
 * lacks). Needed because the first launch, and the first launch after an update, make their
 * sign-in check and first loads before the newest worker controls the page, so they were never
 * stored. Also asks, once, that the browser keep this site's storage rather than evict it: only in
 * the installed app, the one taken on the road. In a browser tab Firefox puts that question to the
 * person in a popup, which nobody on a desktop needs; the others decide quietly.
 */
export function warmOfflineCopy(urls: string[]): void {
  const sw = navigator.serviceWorker;
  if (!sw) return;
  warmUrls = urls;
  const post = () => sw.controller?.postMessage({ type: "tp-warm", api: warmUrls });
  // A worker whose install outlasted the wait gets the list when it takes over.
  if (!warmOnHandover) { warmOnHandover = true; sw.addEventListener("controllerchange", post); }
  void whenControlled().then(post);
  if (!persistAsked && installed()) {
    persistAsked = true;
    void (async () => {
      try {
        if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
      } catch { /* not offered: the browser decides */ }
    })();
  }
}

/** Opened from the home screen (an installed app), not in a browser tab. */
function installed(): boolean {
  return window.matchMedia?.("(display-mode: standalone)").matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** iOS Safari has no requestIdleCallback; a short timeout stands in for it. */
function idle(fn: () => void) {
  if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(fn, { timeout: 4000 });
  else window.setTimeout(fn, 1500);
}

type NetworkInfo = { saveData?: boolean; effectiveType?: string };

/**
 * Once the first screen is up, download the pages the phone needs offline, then the other two
 * bottom-bar pages, one at a time so they never compete with what's on screen. Save-Data or a
 * 2g connection skips the optional two, never the offline ones. If an offline page fails (no
 * signal, or a deploy mid-way), the next call tries again.
 */
let warmed = false;
export function warmPages(): void {
  if (warmed) return;
  warmed = true;
  const conn = (navigator as Navigator & { connection?: NetworkInfo }).connection;
  const sparing = !!conn?.saveData || /(^|-)2g$/.test(conn?.effectiveType || "");
  idle(() => {
    void whenControlled().then(async () => {
      for (const tab of OFFLINE_PAGES) {
        try { await PRELOAD.get(tab)?.(); } catch { warmed = false; }
      }
      if (sparing) return;
      for (const tab of ["Expenses", "Places"]) {
        try { await PRELOAD.get(tab)?.(); } catch { /* opening it will say so */ }
      }
    });
  });
}
