// Putting two people's changes to one plan together. A save sends the whole plan, so when somebody
// else saved in between, this works out who changed what since both started from the same version.
// Pure and dependency-free, like plan.ts, so it can be tested without a browser.

import type { PlanDay, PlanDoc, PlanItem } from "./types";

/** The parts of a day a person changes. The rest (its city, alarm, warnings) came with the plan. */
const PARTS = ["summary", "wake_time", "items"] as const;
export type DayParts = Partial<Pick<PlanDay, (typeof PARTS)[number]>>;

/**
 * What the server holds, per day, in the parts of it that two people changed differently. The
 * day's own version stays on screen and the other one stays saved until a person picks.
 */
export type Held = Record<string, DayParts>;

type Fields = Record<string, unknown>;

/** Equal once saved: the order of the keys doesn't count, and a missing value is the same as none. `but`: nor does this field. */
export function same(a: unknown, b: unknown, but?: string): boolean {
  if (a === b || (a == null && b == null)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a == null || b == null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && a.length !== (b as unknown[]).length) return false;
  const [x, y] = [a as Fields, b as Fields];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((k) => k === but || same(x[k], y[k], but));
}

/** Nothing to choose between. Two people who both add a "Rest" have the same day, though each gave theirs its own key. */
const alike = (a: unknown, b: unknown) => same(a, b, "known_as");

/** The plan with the other version of every day still waiting for a choice: what gets saved. */
export function withHeld(doc: PlanDoc, held: Held): PlanDoc {
  if (Object.keys(held).length === 0) return doc;
  return { ...doc, days: doc.days.map((d) => (held[d.id] ? { ...d, ...held[d.id] } : d)) };
}

/** What the trip itself puts on a day: bookings, arrivals. */
const fixed = (d: PlanDay) => (d.items || []).filter((it) => it.pinned);
/** Only that: a day nobody has worked on yet. */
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

/** What a stop is known by, however it's changed: its booking, its place, else its key or the title it had first. */
const stopKey = (it: PlanItem) => (it.booking_id != null ? `b${it.booking_id}` : it.place_id != null ? `p${it.place_id}` : it.known_as ?? it.title);

/**
 * A stop's new title. It's still the same stop: dragged to another day and then renamed, it was taken for another one.
 * So one without a key keeps its first title for it, unless another stop goes by that too: a plan from before stops
 * had keys can say "Lunch" on every day, and two of those, named after two restaurants, would be taken for each other.
 */
export function renamed(it: PlanItem, title: string, { days }: PlanDoc): Partial<PlanItem> {
  const key = it.known_as ?? it.title;
  const shared = it.known_as == null && days.flatMap((d) => d.items ?? []).filter((x) => stopKey(x) === key).length > 1;
  return { title, known_as: shared || key === title ? undefined : key };
}

/** A day's stops as the chat proposes them. One that was there keeps what it goes by, any other gets its own (`key`). */
export function rekeyed(items: PlanItem[], was: PlanItem[] = [], key: () => string): PlanItem[] {
  const rest = [...was];
  return items.map((it) => {
    const i = rest.findIndex((x) => x.title === it.title);
    return { ...it, known_as: i < 0 ? key() : rest.splice(i, 1)[0].known_as };
  });
}

/**
 * The stops of `a` that `b` hasn't got, one for one. A stop that is moved gets a new time, so that
 * doesn't count, and with `changed` nor does anything else about it. Of several with one name, the
 * ones most alike belong together: they are paired off first.
 */
function minus(a: PlanItem[] = [], b: PlanItem[] = [], changed = false): PlanItem[] {
  const rest = [...b];
  const pairOff = (items: PlanItem[], alike: (x: PlanItem, y: PlanItem) => boolean) => items.filter((it) => {
    const i = rest.findIndex((x) => alike(x, it));
    if (i >= 0) rest.splice(i, 1);
    return i < 0;
  });
  const left = pairOff(pairOff(a, same), (x, y) => same({ ...x, time: "" }, { ...y, time: "" }));
  return changed ? pairOff(left, (x, y) => stopKey(x) === stopKey(y)) : left;
}

/**
 * One version of a day's stops (`own`), with what the other person moved between this day and
 * another one moved in it too. A move changes two days, and only one of them may be waiting for a
 * choice: whichever version was picked, the stop could end up on neither day, or on both.
 */
function withMoves(own: PlanItem[] | undefined, here: Trio, by: "mine" | "theirs", trios: Trio[], typing = false): PlanItem[] {
  const came = (t: Trio) => minus(t[by]?.items, t.was?.items, true);
  const went = (t: Trio) => minus(t.was?.items, t[by]?.items, true);
  const both = (a: PlanItem[], b: PlanItem[]) => minus(a, minus(a, b, true));
  const others = trios.filter((t) => t !== here);
  const movedIn = both(came(here), others.flatMap(went));
  const movedOut = both(went(here), others.flatMap(came));
  // With the cursor in this list nothing is taken out of it: the next letter would land in another stop.
  return [...(typing ? own ?? [] : minus(own, movedOut)), ...minus(movedIn, minus(own, here.was?.items, true), true)];
}

/** What waits for a choice, after an edit here: a stop moved into or out of such a day is moved in both versions. */
export function heldAfter(held: Held, was: PlanDoc, now: PlanDoc): Held {
  const trios = lineUp(was, now, withHeld(was, held));
  return Object.fromEntries(Object.entries(held).map(([id, parts]) => {
    const here = trios.find((t) => t.mine?.id === id);
    return [id, parts.items && here ? { ...parts, items: withMoves(parts.items, here, "mine", trios) } : parts];
  }));
}

export type Merged = { doc: PlanDoc; held: Held };

/**
 * A stop that was in both versions stays in both. With two days waiting it can be on one of them in mine and on
 * the other in theirs, and then "mine" for the one and "theirs" for the other would leave it on neither. So when a
 * version has lost it, it's put on the waiting day where the other version still has it. After somebody else's
 * save only my version is mended like that: what they took off, they meant to. Of a stop my version has several
 * times ("Rest" on most days) nobody can say which one is missing, so those are left alone.
 */
function keepStops(was: Merged, now: Merged, inBoth: boolean): Merged {
  const keys = (doc: PlanDoc) => doc.days.flatMap((d) => d.items ?? []).map(stopKey);
  const saved = ({ doc, held }: Merged) => keys(withHeld(doc, held));
  const [mineWas, otherWas, mineNow, otherNow] = [keys(was.doc), saved(was), keys(now.doc), saved(now)];
  const missing = (from: string[]) => (it: PlanItem) => {
    const key = stopKey(it);
    if (from.includes(key) || !otherWas.includes(key) || mineWas.filter((k) => k === key).length !== 1) return false;
    from.push(key); // once is enough
    return true;
  };
  const held = { ...now.held };
  const days = now.doc.days.map((d) => {
    const { items: other, ...rest } = held[d.id] ?? {};
    if (!other) return d;
    const mine = d.items ?? [];
    const toMine = other.filter(missing(mineNow));
    const toOther = inBoth ? mine.filter(missing(otherNow)) : [];
    if (!toMine.length && !toOther.length) return d;
    const [items, others] = [[...mine, ...toMine], [...other, ...toOther]];
    if (!alike(items, others)) held[d.id] = { ...rest, items: others };
    else if (Object.keys(rest).length) held[d.id] = rest;
    else delete held[d.id];
    return { ...d, items };
  });
  return { doc: { ...now.doc, days }, held };
}

/** The choice on a day that waits: mine stays, or theirs comes in. */
export function answer({ doc, held }: Merged, dayId: string, whose: "mine" | "theirs"): Merged {
  const { [dayId]: theirs, ...rest } = held;
  return keepStops({ doc, held }, { doc: whose === "theirs" ? withHeld(doc, { [dayId]: theirs }) : doc, held: rest }, true);
}

/** Where the cursor is, or which day's stop is being dragged. */
export type InHand = { dayId: string; part: "summary" | "items" };

/**
 * `mine` and `theirs`, both made from `base`, as one plan. A day, or a part of one, that only one
 * side changed comes from that side. Where both changed the same part differently, mine stays in
 * the plan and theirs comes back in `held`. Only what a person can change is ever held (PARTS):
 * for the rest, and for the date a day is on, theirs counts. A stop either of them dragged to
 * another day is moved in both versions (withMoves).
 *
 * - `held`: what was already waiting for a choice, by my days' ids. It keeps waiting.
 * - `inHand`: the part of a day the cursor is in right now. It isn't swapped for theirs without
 *   asking: with another list of stops under it, the next letter would land in another stop.
 */
export function mergePlans(
  base: PlanDoc | null, mine: PlanDoc, theirs: PlanDoc,
  { held = {}, inHand = null }: { held?: Held; inHand?: InHand | null } = {},
): Merged {
  const nowHeld: Held = {};
  const moved = new Set<string>();
  const days: PlanDay[] = [];

  const trios = lineUp(base, mine, theirs);
  // The same with my days as they were saved. What I moved is told by these: on a day that waits for a choice,
  // the list on my screen never was saved, and a stop of theirs that it lacks isn't one I took away.
  const saves = lineUp(base, withHeld(mine, held), theirs);
  for (const [i, here] of trios.entries()) {
    const { was, mine: m, theirs: t } = here;
    if (!m || !t) {
      // On one side only. Added there, or changed there and dropped by the other: kept. Dropped by
      // one and left alone by the other: gone.
      const only = m ?? t;
      if (only && !(was && same(only, was))) days.push(only);
      continue;
    }
    const before = (was ?? {}) as Fields;
    const mineF = m as Fields;
    const theirsF = t as Fields;
    // Both added this date: there is no earlier version, but a side that only has what the trip
    // itself put there hasn't changed anything. With both filled in, that is what it was before; of
    // two wake-up times, nobody can say which one was.
    const blank: Fields | null = was ? null : untouched(m) ? mineF : untouched(t) ? theirsF : { summary: "", items: fixed(m) };
    const day: Fields = {};
    const typing = (f: string) => inHand?.dayId === m.id && inHand.part === f;
    /** Both have the same. Two stops that only look it, a "Lunch" dragged here from one day and one from another, are two. */
    const agreed = (f: string) => same(mineF[f], theirsF[f]) || (alike(mineF[f], theirsF[f]) && (f !== "items"
      || (alike(withMoves(m.items, here, "theirs", trios), t.items) && alike(withMoves(t.items, saves[i], "mine", saves), m.items))));
    /** Mine stays on screen and theirs waits, unless the moves are all there was between them. */
    const hold = (f: string) => {
      const stops = f === "items";
      day[f] = stops ? withMoves(m.items, here, "theirs", trios, typing(f)) : mineF[f];
      const other = stops ? withMoves(t.items, saves[i], "mine", saves) : theirsF[f];
      if (!alike(day[f], other)) (nowHeld[t.id] ??= {})[f as "summary"] = other as string;
    };
    for (const f of new Set([...Object.keys(before), ...Object.keys(mineF), ...Object.keys(theirsF)])) {
      const mineChanged = !alike(mineF[f], blank ? blank[f] : before[f]);
      const theirsChanged = !alike(theirsF[f], blank ? blank[f] : before[f]);
      if (f === "id" || agreed(f)) day[f] = theirsF[f];
      else if (held[m.id] && f in held[m.id]) hold(f);
      else if (!mineChanged && !typing(f)) day[f] = theirsF[f];
      else if (!theirsChanged) day[f] = mineF[f];
      else if (!(PARTS as readonly string[]).includes(f)) day[f] = theirsF[f];
      else hold(f);
    }
    if (day.date !== t.date) moved.add(t.id);
    days.push(day as unknown as PlanDay);
  }

  const now = { doc: { ...mergeRest(base, mine, theirs), days: settleDates(days, theirs, moved) }, held: nowHeld } as Merged;
  return keepStops({ doc: mine, held }, now, false);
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
