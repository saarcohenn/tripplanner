// Putting two people's changes to one plan together. A save sends the whole plan, so when somebody
// else saved in between, this works out who changed what since both started from the same version.
// Pure and dependency-free, like plan.ts, so it can be tested without a browser.

import type { PlanDay, PlanDoc } from "./types";

/** The parts of a day a person changes. The rest (its city, alarm, warnings) came with the plan. */
const PARTS = ["summary", "wake_time", "items"] as const;
export type DayParts = Partial<Pick<PlanDay, (typeof PARTS)[number]>>;

/**
 * What the server holds, per day, in the parts of it that two people changed differently. The
 * day's own version stays on screen and the other one stays saved until a person picks.
 */
export type Held = Record<string, DayParts>;

type Fields = Record<string, unknown>;

/** Equal once saved: the order of the keys doesn't count, and a missing value is the same as none. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b || (a == null && b == null)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a == null || b == null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && a.length !== (b as unknown[]).length) return false;
  const [x, y] = [a as Fields, b as Fields];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((k) => same(x[k], y[k]));
}

/** The plan with the other version of every day still waiting for a choice: what gets saved. */
export function withHeld(doc: PlanDoc, held: Held): PlanDoc {
  if (Object.keys(held).length === 0) return doc;
  return { ...doc, days: doc.days.map((d) => (held[d.id] ? { ...d, ...held[d.id] } : d)) };
}

/** Only what the trip itself put there (bookings, arrivals): a day nobody has worked on yet. */
const untouched = (d: PlanDay) => !d.summary && (d.items || []).every((it) => it.pinned);

type Trio = { was?: PlanDay; mine?: PlanDay; theirs?: PlanDay };

/** The days of all three versions, lined up: by id, then by date (a new plan's days have new ids). */
function lineUp(base: PlanDoc | null, mine: PlanDoc, theirs: PlanDoc): Trio[] {
  const byId = new Map<string, Trio>();
  const add = (days: PlanDay[], side: keyof Trio) => {
    for (const d of days) byId.set(d.id, { ...byId.get(d.id), [side]: d });
  };
  add(base?.days ?? [], "was");
  add(mine.days, "mine");
  add(theirs.days, "theirs");
  const trios = [...byId.values()];
  const ours = trios.filter((t) => !t.theirs);
  const out = trios.filter((t) => t.theirs);
  for (const t of out) {
    if (t.was || t.mine) continue;
    const at = ours.findIndex((o) => (o.was ?? o.mine)!.date === t.theirs!.date);
    if (at >= 0) Object.assign(t, ours.splice(at, 1)[0]);
  }
  return [...out, ...ours];
}

/** Where the cursor is, or which day's stop is being dragged. */
export type InHand = { dayId: string; part: "summary" | "items" };

export type Merged = { doc: PlanDoc; held: Held };

/**
 * `mine` and `theirs`, both made from `base`, as one plan. A day, or a part of one, that only one
 * side changed comes from that side. Where both changed the same part differently, mine stays in
 * the plan and theirs comes back in `held`. Only what a person can change is ever held (PARTS):
 * for the rest, and for the date a day is on, theirs counts.
 *
 * - `held`: what was already waiting for a choice, by my days' ids. It keeps waiting.
 * - `sent`: a save of mine that got no answer. Whatever the server holds exactly as I sent it is
 *   my own change, not somebody else's.
 * - `inHand`: the part of a day the cursor is in right now. It isn't swapped for theirs without
 *   asking: with another list of stops under it, the next letter would land in another stop.
 */
export function mergePlans(
  base: PlanDoc | null, mine: PlanDoc, theirs: PlanDoc,
  { held = {}, sent = null, inHand = null }: { held?: Held; sent?: PlanDoc | null; inHand?: InHand | null } = {},
): Merged {
  const nowHeld: Held = {};
  const moved = new Set<string>();
  const days: PlanDay[] = [];

  for (const { was, mine: m, theirs: t } of lineUp(base, mine, theirs)) {
    if (!m || !t) {
      // On one side only. Added there, or changed there and dropped by the other: kept. Dropped by
      // one and left alone by the other: gone.
      const only = m ?? t;
      if (only && !(was && same(only, was))) days.push(only);
      continue;
    }
    const before = (was ?? {}) as Fields;
    const atSend = (sent?.days.find((d) => d.id === m.id) ?? {}) as Fields;
    const mineF = m as Fields;
    const theirsF = t as Fields;
    // Both added this date: there is no earlier version, but a side that only has what the trip
    // itself put there hasn't changed anything.
    const blank = was ? null : untouched(m) ? mineF : untouched(t) ? theirsF : { summary: "", items: [], wake_time: m.wake_time };
    const day: Fields = {};
    for (const f of new Set([...Object.keys(before), ...Object.keys(mineF), ...Object.keys(theirsF)])) {
      const mineChanged = !same(mineF[f], blank ? blank[f] : before[f]);
      const theirsChanged = !same(theirsF[f], blank ? blank[f] : before[f]);
      if (f === "id" || same(mineF[f], theirsF[f])) day[f] = theirsF[f];
      else if (held[m.id] && f in held[m.id]) { day[f] = mineF[f]; (nowHeld[t.id] ??= {})[f as "summary"] = theirsF[f] as string; }
      else if (f in atSend && same(theirsF[f], atSend[f])) day[f] = mineF[f];
      else if (!mineChanged && !(inHand?.dayId === m.id && inHand.part === f)) day[f] = theirsF[f];
      else if (!theirsChanged) day[f] = mineF[f];
      else if (!(PARTS as readonly string[]).includes(f)) day[f] = theirsF[f];
      else { day[f] = mineF[f]; (nowHeld[t.id] ??= {})[f as "summary"] = theirsF[f] as string; }
    }
    if (day.date !== t.date) moved.add(t.id);
    days.push(day as unknown as PlanDay);
  }

  return { doc: { ...mergeRest(base, mine, theirs), days: settleDates(days, theirs, moved) }, held: nowHeld };
}

/** The plan's own fields besides its days (the notes): the side that changed one, else theirs. */
function mergeRest(base: PlanDoc | null, mine: PlanDoc, theirs: PlanDoc): Fields {
  const [b, m, t] = [(base ?? {}) as Fields, mine as unknown as Fields, theirs as unknown as Fields];
  const out: Fields = {};
  for (const k of new Set([...Object.keys(m), ...Object.keys(t)])) out[k] = same(t[k], b[k]) ? m[k] : t[k];
  return out;
}

/** A trip without dates has days called "Day 1", "Day 2", or nothing at all. */
const dated = (d: PlanDay) => /^\d{4}-\d\d-\d\d$/.test(d.date);

/**
 * Back in date order, one day per date. Two people rearranging the same days can leave two of them
 * on one date: then the arrangement already saved stands and my moves are the ones dropped. A day I
 * added on a date that has since been taken goes if nothing was put in it. With something in it, it
 * stays, and the strip shows both, so nobody's work disappears.
 */
function settleDates(days: PlanDay[], theirs: PlanDoc, moved: Set<string>): PlanDay[] {
  const twice = (d: PlanDay) => dated(d) && days.some((o) => o !== d && o.date === d.date);
  const saved = new Map(theirs.days.map((d, i) => [d.id, { date: d.date, i }]));
  if (days.some(twice)) days = days.map((d) => (moved.has(d.id) ? { ...d, date: saved.get(d.id)!.date } : d));
  if (days.some(twice)) days = days.filter((d) => saved.has(d.id) || !untouched(d) || !twice(d));
  if (!days.every(dated)) return days; // in the saved order: "Day 10" would come before "Day 2"
  // Two on one date keep the saved order, or two open apps would keep saving their own over each other.
  const at = (d: PlanDay) => saved.get(d.id)?.i ?? theirs.days.length;
  return days.sort((a, b) => a.date.localeCompare(b.date) || at(a) - at(b));
}
