// Run: cd frontend && npm test   (Node 22.18 or later: it reads the .ts files as they are)
// Two people's changes to one plan, put together. Plain functions, so there is no browser here.
import test from "node:test";
import assert from "node:assert/strict";
import { mergePlans, same, withHeld } from "../src/planMerge.ts";
import { moveDayToDate } from "../src/plan.ts";

const date = (n) => `2026-12-${String(n).padStart(2, "0")}`;
const stop = (title, more = {}) => ({ time: "09:00", kind: "visit", title, place_id: null, duration_min: 60, ...more });
const day = (n, more = {}) => ({
  id: `d${n}`, date: date(n), city: "Tokyo", wake_time: "08:00", summary: `Day ${n}`, items: [stop(`a${n}`), stop(`b${n}`)], ...more,
});
const blank = (id, n, more = {}) => ({ id, date: date(n), city: "Tokyo", wake_time: "08:00", summary: "", items: [], ...more });
const plan = (...days) => ({ days: days.map((d) => (typeof d === "number" ? day(d) : d)), notes: "n" });
const change = (p, id, patch) => ({ ...p, days: p.days.map((d) => (d.id === id ? { ...d, ...patch } : d)) });
const add = (p, d) => ({ ...p, days: [...p.days, d].sort((a, b) => a.date.localeCompare(b.date)) });
const get = (p, id) => p.days.find((d) => d.id === id);
const ids = (p) => p.days.map((d) => d.id);
const stops = (d) => d.items.map((it) => it.title);
const copy = (x) => JSON.parse(JSON.stringify(x));

test("same: key order and missing or null don't count, values do", () => {
  assert.ok(same({ a: 1, b: [1, { c: null }] }, { b: [1, {}], a: 1 }));
  for (const [a, b] of [[[1, 2], [2, 1]], [{ a: 0 }, { a: "" }], [{ a: 0 }, {}], [[], {}], [[1], [1, null]], ["", null]]) {
    assert.ok(!same(a, b), JSON.stringify([a, b]));
  }
});

test("different days, or different parts of one day: both changes, nobody is asked", () => {
  const base = plan(1, 2, 3);
  let r = mergePlans(base, change(base, "d1", { summary: "mine" }), change(base, "d3", { items: [] }));
  assert.equal(get(r.doc, "d1").summary, "mine");
  assert.deepEqual(get(r.doc, "d3").items, []);
  assert.deepEqual(r.held, {});
  r = mergePlans(base, change(base, "d1", { summary: "mine" }), change(base, "d1", { items: [stop("theirs")], wake_time: "07:00" }));
  const d = get(r.doc, "d1");
  assert.deepEqual([d.summary, stops(d), d.wake_time, r.held], ["mine", ["theirs"], "07:00", {}]);
});

test("the same day's stops: mine stay on screen, theirs stay saved until one is picked", () => {
  const base = plan(1, 2);
  const mine = change(base, "d1", { items: [stop("mine")], summary: "my words" });
  const r = mergePlans(base, mine, change(base, "d1", { items: [stop("theirs")] }));
  assert.deepEqual(stops(get(r.doc, "d1")), ["mine"]);
  assert.deepEqual(Object.keys(r.held.d1), ["items"]);
  const saved = get(withHeld(r.doc, r.held), "d1");
  assert.deepEqual([stops(saved), saved.summary], [["theirs"], "my words"]);
});

test("the same change on both sides asks nothing", () => {
  const base = plan(1);
  const r = mergePlans(base, change(base, "d1", { items: [stop("x")] }), change(base, "d1", { items: [copy(stop("x"))] }));
  assert.deepEqual(r.held, {});
});

test("only what a person can change is ever asked about: the city, the alarm and the rest take the saved one", () => {
  const base = plan(1);
  const r = mergePlans(
    base,
    change(base, "d1", { city: "Nara", alarm_time: "05:00", warnings: ["mine"] }),
    change(base, "d1", { city: "Kyoto", alarm_time: "06:00", warnings: ["theirs"] }),
  );
  const d = get(r.doc, "d1");
  assert.deepEqual([d.city, d.alarm_time, d.warnings, r.held], ["Kyoto", "06:00", ["theirs"], {}]);
});

test("a day waiting for a choice keeps waiting, with their newest version", () => {
  const base = plan(1);
  const theirs = change(base, "d1", { items: [stop("theirs")] });
  const first = mergePlans(base, change(base, "d1", { items: [stop("mine")] }), theirs);
  const readAgain = mergePlans(theirs, first.doc, theirs, { held: first.held });
  assert.deepEqual(readAgain, first);
  const newer = change(theirs, "d1", { items: [stop("theirs 2")] });
  const second = mergePlans(theirs, first.doc, newer, { held: first.held });
  assert.deepEqual([stops(get(second.doc, "d1")), stops(second.held.d1)], [["mine"], ["theirs 2"]]);
  const agreed = mergePlans(newer, second.doc, change(newer, "d1", { items: [stop("mine")] }), { held: second.held });
  assert.deepEqual(agreed.held, {});
});

test("moving a day while the other edits it: the move and the edit", () => {
  const base = plan(1, 2, 3);
  const r = mergePlans(base, moveDayToDate(base, "d1", date(3)), change(base, "d1", { items: [stop("theirs")] }));
  assert.deepEqual([ids(r.doc), stops(get(r.doc, "d1")), r.held], [["d3", "d2", "d1"], ["theirs"], {}]);
  const swaps = mergePlans(plan(1, 2, 3, 4), moveDayToDate(plan(1, 2, 3, 4), "d1", date(2)), moveDayToDate(plan(1, 2, 3, 4), "d3", date(4)));
  assert.deepEqual(ids(swaps.doc), ["d2", "d1", "d4", "d3"]);
});

test("two rearrangements of the same days: the saved one stands, one day per date, my words kept", () => {
  const base = plan(1, 2, 3);
  const theirs = moveDayToDate(base, "d1", date(2));
  const r = mergePlans(base, moveDayToDate(change(base, "d1", { summary: "mine" }), "d1", date(3)), theirs);
  assert.deepEqual(ids(r.doc), ids(theirs));
  assert.equal(get(r.doc, "d1").summary, "mine");
});

test("a trip without dates: its days keep the order they are in, whatever they are called", () => {
  for (const names of [Array.from({ length: 12 }, (_, i) => `Day ${i + 1}`), ["", "", ""], [undefined, null, "Arrival"]]) {
    const base = { days: names.map((date, i) => day(1, { id: `x${i}`, date })) };
    const last = `x${names.length - 1}`;
    const theirs = change(base, last, { summary: "theirs" });
    let r = mergePlans(base, change(base, "x0", { summary: "mine" }), theirs);
    assert.deepEqual(ids(r.doc), ids(base));
    assert.deepEqual([get(r.doc, "x0").summary, get(r.doc, last).summary, r.held], ["mine", "theirs", {}]);
    r = mergePlans(base, change(base, "x1", { date: date(5) }), theirs);
    assert.equal(get(r.doc, "x1").date, date(5), "a date I gave one of them stays");
  }
});

test("both add the missing day: one day, under the saved id, asked about only if both worked on it", () => {
  const base = plan(1, 3);
  const checkIn = { items: [stop("Check in", { pinned: true, booking_id: 1 })] };
  let r = mergePlans(base, add(base, blank("m", 2, checkIn)), add(base, blank("t", 2, checkIn)));
  assert.deepEqual([ids(r.doc), r.held], [["d1", "t", "d3"], {}]);
  r = mergePlans(base, add(base, blank("m", 2, { items: [stop("mine")] })), add(base, blank("t", 2, checkIn)));
  assert.deepEqual([stops(get(r.doc, "t")), r.held], [["mine"], {}]);
  r = mergePlans(base, add(base, blank("m", 2, checkIn)), add(base, blank("t", 2, { summary: "theirs" })));
  assert.deepEqual([get(r.doc, "t").summary, r.held], ["theirs", {}]);
  r = mergePlans(base, add(base, blank("m", 2, { items: [stop("mine")] })), add(base, blank("t", 2, { items: [stop("theirs")] })));
  assert.deepEqual([stops(get(r.doc, "t")), stops(r.held.t)], [["mine"], ["theirs"]]);
});

test("a day added on a date they moved another one to: gone if empty, both kept if not", () => {
  const base = plan(1, 2);
  const theirs = moveDayToDate(base, "d2", date(3));
  assert.deepEqual(ids(mergePlans(base, add(base, blank("m", 3)), theirs).doc), ["d1", "d2"]);
  assert.deepEqual(ids(mergePlans(base, add(base, blank("m", 3, { summary: "mine" })), theirs).doc), ["d1", "d2", "m"]);
  // Two on one date keep the saved order, or two open apps would keep saving their own over each other.
  const saved = plan(1, blank("m", 3, { summary: "mine" }), day(2, { date: date(3) }));
  assert.deepEqual(ids(mergePlans(theirs, theirs, saved).doc), ["d1", "m", "d2"]);
});

test("a new plan while this one is edited: days pair by date, and an edited day it dropped stays", () => {
  const base = plan(1, 2, 3);
  const generated = (...ns) => ({ days: ns.map((n) => day(n, { id: `new${n}`, summary: `New ${n}`, items: [stop("gen")] })), notes: "gen" });
  let r = mergePlans(base, change(base, "d2", { summary: "mine" }), generated(1, 2));
  assert.deepEqual([ids(r.doc), r.doc.notes], [["new1", "new2"], "gen"]);
  assert.deepEqual([get(r.doc, "new2").summary, stops(get(r.doc, "new2")), r.held], ["mine", ["gen"], { new2: { summary: "New 2" } }]);
  r = mergePlans(base, change(base, "d3", { summary: "mine" }), generated(1));
  assert.deepEqual(ids(r.doc), ["new1", "d3"]);
});

test("no plan when I started laying one out, and there is one now: that one", () => {
  const mine = { days: [blank("m1", 1, { items: [stop("Check in", { pinned: true })] })] };
  assert.deepEqual(mergePlans(null, mine, plan(1, 2)), { doc: plan(1, 2), held: {} });
});

test("a save whose answer was lost, then more edits: never a conflict with myself", () => {
  const base = plan(1, 2, 3);
  const sent = change(base, "d1", { items: [stop("one")] });
  const mine = change(base, "d1", { items: [stop("one"), stop("two")] });
  let r = mergePlans(base, mine, copy(sent), { sent });
  assert.deepEqual([stops(get(r.doc, "d1")), r.held], [["one", "two"], {}]);
  r = mergePlans(base, mine, change(copy(sent), "d3", { summary: "theirs" }), { sent }); // somebody saved on top of it
  assert.deepEqual([stops(get(r.doc, "d1")), get(r.doc, "d3").summary, r.held], [["one", "two"], "theirs", {}]);
  r = mergePlans(base, mine, change(base, "d1", { items: [stop("theirs")] }), { sent }); // it never got there
  assert.deepEqual(stops(r.held.d1), ["theirs"]);
});

test("the part the cursor is in isn't swapped without asking, the rest of the day is", () => {
  const base = plan(1, 2);
  const theirs = change(base, "d1", { items: [stop("theirs")] });
  let r = mergePlans(base, base, theirs, { inHand: { dayId: "d1", part: "items" } });
  assert.deepEqual([stops(get(r.doc, "d1")), stops(r.held.d1)], [["a1", "b1"], ["theirs"]]);
  r = mergePlans(base, base, theirs, { inHand: { dayId: "d1", part: "summary" } });
  assert.deepEqual([stops(get(r.doc, "d1")), r.held], [["theirs"], {}]);
});

// ---------- random edits, always the same ones ----------
let seed = 1;
let made = 0;
const rnd = (n) => { seed = (seed * 16807) % 2147483647; return seed % n; };

function edit(p, who) {
  let next = copy(p);
  for (let i = 0; i <= rnd(3); i++) {
    const d = next.days[rnd(next.days.length)];
    [
      () => { d.summary = `${who} ${++made}`; },
      () => { d.items.push(stop(`${who} ${++made}`)); },
      () => { d.items.shift(); },
      () => { d.wake_time = ["06:00", "07:00", "09:00"][rnd(3)]; },
      () => { next = moveDayToDate(next, d.id, date(1 + rnd(8))); },
      () => { for (let n = 1; n <= 8; n++) if (!next.days.some((x) => x.date === date(n))) next = add(next, blank(`${who}${++made}`, n)); },
    ][rnd(6)]();
  }
  return next;
}
const written = (p) => p.days.flatMap((d) => [d.summary, ...stops(d)]).filter(Boolean);

test("whatever two people do, what either of them wrote is on screen or saved, and it ends in one plan", () => {
  for (let i = 0; i < 4000; i++) {
    const base = plan(...[1, 2, 3, 4, 5, 6].filter((n) => n === 1 || rnd(5)));
    const [mine, theirs] = [edit(base, "mine"), edit(base, "theirs")];
    const r = mergePlans(base, mine, theirs);
    const saved = withHeld(r.doc, r.held);
    const news = (p) => written(p).filter((t) => !written(base).includes(t));
    assert.deepEqual(news(mine).filter((t) => !written(r.doc).includes(t)), [], `mine lost (${i})`);
    assert.deepEqual(news(theirs).filter((t) => !written(saved).includes(t)), [], `theirs lost (${i})`);
    assert.equal(new Set(ids(r.doc)).size, r.doc.days.length, `an id twice (${i})`);
    assert.deepEqual(r.doc.days.map((d) => d.date), r.doc.days.map((d) => d.date).sort(), `out of order (${i})`);
    // The other app reads what was saved and has nothing to add, so the two don't save in turns forever.
    assert.ok(same(mergePlans(theirs, theirs, saved).doc, saved), `never settles (${i})`);
    assert.ok(same(mergePlans(saved, r.doc, saved, { held: r.held }), r), `changes when read again (${i})`);
  }
});
