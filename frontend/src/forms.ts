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

/**
 * What this app has put in each field, in order, after what was there first. One of these found there isn't
 * somebody else's, unless it's from before `stored`, the last one known to be stored: then somebody has put
 * it back.
 */
const typed = new Map<string, { texts: string[]; stored: number }>();

type Row = Record<string, unknown>;

/**
 * Saves `fields`, typed over `was`. Where the server has something else by now, it refuses, and `over` is asked with
 * its row and the fields that differ: what to save over instead, or null when this save isn't needed or wanted any
 * more. True once it's stored. Several times if it must be (saves of one person can cross more than once), but not
 * for ever.
 */
export async function putOver(url: string, fields: object, was: object, over: (now: Row, differ: string[]) => object | null) {
  for (let tries = 1; ; tries++) {
    try {
      await api.put(url, { ...fields, was });
      return true;
    } catch (e) {
      const { status, body } = e as { status?: number; body?: { fields?: string[]; now?: Row; trip?: Row } };
      const now = body?.now ?? body?.trip;
      if (status !== 409 || !now || !body?.fields || tries > 5) throw e;
      const next = over(now, body.fields);
      if (!next) return false;
      was = next;
    }
  }
}

/**
 * Saves a field of a row. `was`: what it held when the typing began. What somebody else has written
 * there since is replaced only when this person says so; if not, theirs stays. (A choice from a list
 * has no `was`: the last one counts.)
 */
export async function saveField(url: string, fields: object, was?: Record<string, string>) {
  if (!was) return void (await api.put(url, fields));
  const [[field, value]] = Object.entries(fields);
  const text = String(value ?? "");
  const mine = typed.get(`${url} ${field}`) ?? { texts: [was[field]], stored: 0 };
  typed.set(`${url} ${field}`, mine);
  let known = mine.stored; // before this one goes out: its answer can come after a later one's
  const turn = mine.texts.push(text) - 1;
  const done = await putOver(url, fields, was, (row) => {
    const now = String(row[field] ?? "");
    const own = mine.texts.lastIndexOf(now);
    if (own > turn) return null; // a later save of this field got there first
    // The question first: under a long note it would be out of sight.
    if (own < known && !window.confirm(`Somebody else changed this meanwhile. Replace it with yours? If not, theirs stays and yours is dropped.\n\nTheirs: ${now || "(empty)"}\n\nYours: ${text || "(empty)"}`)) return null;
    known = Math.max(known, own);
    return { [field]: now };
  });
  if (done) mine.stored = Math.max(mine.stored, turn);
}

/**
 * The form with a trip's details. While something it sent isn't known to be stored, it outlives its page:
 * left and opened again before the answer came, or after a save that didn't work, it goes on where it was.
 */
export type TripForm = {
  form: Trip;
  /** The trip it follows, and what its fields held when the typing in them began: what's stored, as far as it's known. */
  seed: { detail: TripDetail; from: Trip };
  /** What it has sent, in order, each with the trip it was typed over, and the last one known to be stored. */
  sent: { mine: Partial<Trip>; over: Trip }[];
  stored: number;
  /** The last one that wasn't to replace what somebody else has written, or was refused for good. */
  givenUp: number;
};
const tripForms = new Map<number, TripForm>();
export const keepForm = (f: TripForm) => void tripForms.set(f.seed.detail.trip.id, f);
/**
 * Its page goes away, and with it what was typed and never sent, or was given up. Only what was sent and isn't in the
 * trip on screen yet stays: not stored, or not read again since. And only the fields that were sent: a budget emptied
 * by mistake after that would have gone out with the next save.
 */
export function leaveForm(f: TripForm) {
  const { trip } = f.seed.detail;
  const turn = f.sent.length - 1;
  const last = f.sent[turn];
  if (!last || f.givenUp === turn || (f.stored === turn && last.over !== trip)) return void tripForms.delete(trip.id);
  const sent = (t: Trip): Trip => ({ ...trip, ...Object.fromEntries(Object.keys(last.mine).map((k) => [k, t[k as keyof Trip]])) });
  f.form = sent(f.form);
  f.seed = { ...f.seed, from: sent(f.seed.from) };
}
export function tripForm(detail: TripDetail): TripForm {
  const kept = tripForms.get(detail.trip.id);
  // All stored, and the trip read again since: then the trip has it all, and maybe somebody else's changes.
  if (kept && (kept.stored < kept.sent.length - 1 || kept.seed.detail === detail)) return kept;
  return { form: { ...detail.trip }, seed: { detail, from: detail.trip }, sent: [], stored: -1, givenUp: -1 };
}

/** Signed out: what was typed goes with the account that typed it. */
export function forgetForms() {
  typed.clear();
  tripForms.clear();
}
