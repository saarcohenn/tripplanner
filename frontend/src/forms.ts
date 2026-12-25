import { api } from "./api";
import type { Trip, TripDetail } from "./types";

/**
 * An add form once what was in it is saved: `fields` emptied for the next one, except where
 * something new was typed meanwhile (on a slow connection the next one is begun while this one is
 * still on its way).
 */
export function emptied<T>(now: T, saved: T, fields: (keyof T)[]): T {
  return { ...now, ...Object.fromEntries(fields.filter((f) => now[f] === saved[f]).map((f) => [f, ""])) };
}

/** What this page has put in each field, in order: found there, it isn't somebody else's. */
const typed = new Map<string, string[]>();

/**
 * Saves a field of a row. `was`: what it held when the typing began. What somebody else has written
 * there since is replaced only when this person says so; if not, theirs stays. (A choice from a list
 * has no `was`: the last one counts.)
 */
export async function saveField(url: string, fields: object, was?: Record<string, string>) {
  if (!was) return void (await api.put(url, fields));
  const [[field, value]] = Object.entries(fields);
  const text = String(value ?? "");
  const mine = typed.get(`${url} ${field}`) ?? [was[field]];
  typed.set(`${url} ${field}`, mine);
  const turn = mine.push(text) - 1;
  try {
    await api.put(url, { ...fields, was });
  } catch (e) {
    const { status, body } = e as { status?: number; body?: { now?: Record<string, unknown> } };
    if (status !== 409 || !body?.now) throw e;
    const now = String(body.now[field] ?? "");
    const own = mine.lastIndexOf(now);
    if (own > turn) return; // a later save of this field got there first
    // The question first: under a long note it would be out of sight.
    if (own < 0 && !window.confirm(`Somebody else changed this meanwhile. Replace it with yours? If not, theirs stays and yours is dropped.\n\nTheirs: ${now || "(empty)"}\n\nYours: ${text || "(empty)"}`)) return;
    await api.put(url, { ...fields, was: { [field]: now } });
  }
}

/** Trip details whose save was turned down after their page was left: there again when it's opened again. */
export const keptForms = new Map<number, { form: Trip; seed: { detail: TripDetail; from: Trip } }>();

/** Signed out: what was typed goes with the account that typed it. */
export function forgetForms() {
  typed.clear();
  keptForms.clear();
}
