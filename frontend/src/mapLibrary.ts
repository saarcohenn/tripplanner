import { useSyncExternalStore } from "react";

/**
 * Every map draws with one of two libraries: Google's when the server has a key for it, else
 * Leaflet with OpenStreetMap. This is the one place that knows which, so a map downloads only the
 * library it will use, and Google failing on one page isn't tried again on the next.
 */
export type MapLibrary = "google" | "leaflet";

let key: string | null | undefined; // undefined: the server hasn't said yet (App reads /app-config)
let failed: "key" | "script" | null = null;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

/** null while the server hasn't said whether there's a key. */
const library = (): MapLibrary | null => (key === undefined ? null : key && !failed ? "google" : "leaflet");

export function setMapsKey(next: string | null): void {
  key = next;
  listeners.forEach((fn) => fn());
}
/** The server couldn't say: a key that was known stays, else it's OpenStreetMap. */
export function noMapsAnswer(): void {
  if (key === undefined) setMapsKey(null);
}
export const mapsKey = () => key || "";

/**
 * Google can't draw the map: it refused the key, or its script didn't load. Leaflet takes over
 * until the app is reloaded, since Google's script starts only once per page load.
 */
export function googleFailed(why: "key" | "script"): void {
  failed ??= why;
  listeners.forEach((fn) => fn());
}
// Google reports a key it won't take (invalid, API not enabled, billing off, referrer blocked) by
// calling this global, whichever page's map was opened first.
(window as { gm_authFailure?: () => void }).gm_authFailure = () => googleFailed("key");

export const useMapLibrary = () => useSyncExternalStore(subscribe, library);
export const useKeyRefused = () => useSyncExternalStore(subscribe, () => failed === "key");

/** Calls fn once with the library, now or as soon as it's known: to start its download early. */
export function whenMapLibrary(fn: (library: MapLibrary) => void): void {
  const now = library();
  if (now) return fn(now);
  const stop = subscribe(() => { const known = library(); if (known) { stop(); fn(known); } });
}
