import { useEffect, useState } from "react";

/**
 * The current time, re-rendering once a minute so "now" and "next" roll over without a reload, and
 * at once when the app comes back to the front: a phone stops timers while it's in the background.
 */
export function useMinuteClock(): Date {
  const [clock, setClock] = useState(() => new Date());
  useEffect(() => {
    const tick = () => setClock(new Date());
    const onVisible = () => { if (document.visibilityState === "visible") tick(); };
    const t = window.setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  return clock;
}

/** SQLite's datetime('now') — "YYYY-MM-DD HH:MM:SS", UTC with no marker — as a Date. */
export function parseSqliteUtc(s: string | null | undefined): Date | null {
  if (!s) return null;
  const d = new Date(`${s.trim().replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * "just now", "12 min ago", "3 h ago", "yesterday", "4 days ago", then a date. A stamp in UTC
 * made every reader do time-zone arithmetic to learn the one thing it's for: is this fresh?
 */
export function relativeTime(when: Date, now: Date = new Date()): string {
  const min = Math.round((now.getTime() - when.getTime()) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const days = Math.round(h / 24);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  return when.toLocaleDateString(undefined, {
    day: "numeric", month: "short", year: when.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}
