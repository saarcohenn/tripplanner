import crypto from "node:crypto";

// What the server needs to know about a plan's own shape: that it has days, and that each of them
// has an id. The day chat and the day's review are filed under that id, so a day without one had
// neither: the app made an id up for itself, and the server answered that the day wasn't there.

/** A plan the app can open: a list of days, each of them an object. */
export function isPlan(doc: any): boolean {
  return Array.isArray(doc?.days) && doc.days.every((d: any) => d && typeof d === "object" && !Array.isArray(d));
}

const random = () => `d${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;

/**
 * The plan with an id on every day. `fresh` gives every day a new one: a plan just written by a
 * model can carry ids of its own ("day-1"), the same in every plan it writes. Its stops then get a
 * key too (known_as), which the app tells them apart by when two people change the plan: a model
 * calls one "Lunch" on every day. `name` makes the missing ids. The same object comes back when
 * nothing was missing.
 */
export function withDayIds<T extends { days: any[] }>(doc: T, fresh = false, name: (i: number) => string = random): T {
  const seen = new Set<string>();
  let changed = false;
  const days = doc.days.map((d, i) => {
    const known = !fresh && typeof d.id === "string" && d.id !== "" && !seen.has(d.id);
    const id = known ? d.id : name(i);
    seen.add(id);
    if (known) return d;
    changed = true;
    if (!fresh || !Array.isArray(d.items)) return { ...d, id };
    return { ...d, id, items: d.items.map((it: any, n: number) => (it.place_id == null ? { ...it, known_as: `${id}-${n}` } : it)) };
  });
  return changed ? { ...doc, days } : doc;
}
