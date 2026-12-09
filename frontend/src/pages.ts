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

/** Resolves once the service worker controls the page (or after a timeout), so the files
 *  fetched next go through it and land in its cache. */
export function whenControlled(timeoutMs = 10_000): Promise<void> {
  const sw = navigator.serviceWorker;
  if (!sw || sw.controller) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { sw.removeEventListener("controllerchange", done); resolve(); };
    sw.addEventListener("controllerchange", done);
    window.setTimeout(done, timeoutMs);
  });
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
