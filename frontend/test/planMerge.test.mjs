// Run: cd frontend && npm test   (Node 22.18 or later: it reads the .ts files as they are)
// Two people's changes to one plan, put together. Plain functions, so there is no browser here.
import test from "node:test";
import assert from "node:assert/strict";
import { answer, heldAfter, mergePlans, rekeyed, renamed, same, withHeld } from "../src/planMerge.ts";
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
/** A stop dragged onto another day, as the Plan page does it: to the end, at a time that fits there. */
const drag = (p, title, to) => {
  const it = p.days.flatMap((d) => d.items).find((x) => x.title === title);
  return { ...p, days: p.days.map((d) => ({ ...d, items: [...d.items.filter((x) => x !== it), ...(d.id === to ? [{ ...it, time: "17:00" }] : [])] })) };
};
/** The stop called `was` on a day is given another title, letter by letter, as it's typed. */
const retitle = (p, id, was, title) => {
  const i = stops(get(p, id)).indexOf(was);
  for (let n = 1; n <= title.length; n++) {
    p = change(p, id, { items: get(p, id).items.map((it, j) => (j === i ? { ...it, ...renamed(it, title.slice(0, n), p) } : it)) });
  }
  return p;
};

test("both filled in the same added day: whatever differs is asked about, its wake-up time too", () => {
  const checkIn = stop("Check in", { pinned: true });
  const base = plan(1);
  const mine = add(base, blank("m2", 2, { summary: "Temples", wake_time: "06:10", items: [checkIn, stop("Fushimi")] }));
  const { doc, held } = mergePlans(base, mine, add(base, blank("t2", 2, { summary: "Sleep in", items: [checkIn] })));
  const day2 = get(doc, "t2");
  assert.deepEqual([day2.summary, day2.wake_time, stops(day2)], ["Temples", "06:10", ["Check in", "Fushimi"]]);
  assert.deepEqual(held, { t2: { summary: "Sleep in", wake_time: "08:00" } });
});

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

test("a stop dragged to a day the other one changed, or out of it: whichever version is picked, it's on one day", () => {
  const base = plan(1, 2, 3);
  const [moved, worked] = [drag(base, "a1", "d2"), (id) => change(base, id, { items: [...get(base, id).items, stop("lunch")] })];
  for (const [mine, theirs, id, versions] of [
    [moved, worked("d2"), "d2", [["a2", "b2", "a1"], ["a2", "b2", "lunch", "a1"]]],
    [worked("d2"), moved, "d2", [["a2", "b2", "lunch", "a1"], ["a2", "b2", "a1"]]],
    [moved, worked("d1"), "d1", [["b1"], ["b1", "lunch"]]],
    [worked("d1"), moved, "d1", [["b1", "lunch"], ["b1"]]],
  ]) {
    const r = mergePlans(base, mine, theirs);
    assert.deepEqual([stops(get(r.doc, id)), stops(r.held[id])], versions);
    for (const p of [r.doc, withHeld(r.doc, r.held)]) assert.equal(p.days.flatMap(stops).filter((t) => t === "a1").length, 1);
  }
  // Both moved it, to different days: it's on both, and nobody's list is missing it.
  const twice = mergePlans(base, moved, drag(base, "a1", "d3"));
  assert.deepEqual([stops(get(twice.doc, "d1")), stops(get(twice.doc, "d2")), stops(get(twice.doc, "d3")), twice.held], [["b1"], ["a2", "b2", "a1"], ["a3", "b3", "a1"], {}]);
  // The move is all there was between us: nothing to ask.
  const same2 = change(base, "d2", { items: [...get(base, "d2").items].reverse() });
  assert.deepEqual(mergePlans(base, drag(same2, "a1", "d2"), same2).held, {});
});

test("a stop dragged onto a day that waits for a choice, or away from it: moved in the other version too", () => {
  const base = plan(1, 2);
  const { doc, held } = mergePlans(base, change(base, "d2", { items: [stop("mine"), stop("both")] }), change(base, "d2", { items: [stop("both"), stop("theirs")] }));
  const there = drag(doc, "a1", "d2");
  const now = heldAfter(held, doc, there);
  assert.deepEqual([stops(get(there, "d2")), stops(now.d2)], [["mine", "both", "a1"], ["both", "theirs", "a1"]]);
  const back = drag(there, "both", "d1");
  assert.deepEqual(stops(heldAfter(now, there, back).d2), ["theirs", "a1"]);
});

test("a stop dragged to another day and then changed: on one day all the same, whichever version is picked", () => {
  const base = plan(1, 2);
  const there = drag(base, "a1", "d2");
  const edited = (patch) => change(there, "d2", { items: get(there, "d2").items.map((it) => (it.title === "a1" ? { ...it, ...patch(it) } : it)) });
  const moved = edited(() => ({ duration_min: 90 }));
  const worked = change(base, "d2", { items: [...get(base, "d2").items, stop("lunch")] });
  for (const then of [moved, edited((it) => renamed(it, "a1, 19:30 booked", there))]) {
    for (const [mine, theirs] of [[then, worked], [worked, then]]) {
      const r = mergePlans(base, mine, theirs);
      for (const p of [r.doc, withHeld(r.doc, r.held)]) {
        assert.deepEqual(p.days.flatMap((d) => d.items.filter((it) => it.title.startsWith("a1")).map((it) => [d.id, it])), [["d2", get(then, "d2").items[2]]]);
      }
    }
  }
  // Both dragged it to the same day: not twice there either.
  const lunch = (p) => change(p, "d2", { items: [...get(p, "d2").items, stop("lunch")] });
  const r = mergePlans(base, moved, lunch(there));
  assert.deepEqual([stops(get(r.doc, "d2")), stops(r.held.d2)], [["a2", "b2", "a1"], ["a2", "b2", "a1", "lunch"]]);
});

test("a stop that is renamed keeps what it goes by, and one renamed back is as it was", () => {
  const rename = (it, title) => ({ ...it, ...renamed(it, title, plan(9)) });
  const dinner = stop("Dinner");
  const booked = rename(rename(dinner, "Dinner,"), "Dinner, 19:30 booked");
  assert.deepEqual([booked.title, booked.known_as], ["Dinner, 19:30 booked", "Dinner"]);
  assert.ok(same(rename(booked, "Dinner"), dinner));
  // Two added by hand, each with a key of its own: they moved the one and made the other longer.
  const dana = rename(stop("New item", { known_as: "k1" }), "Dinner with Dana");
  const walk = rename(stop("New item", { known_as: "k2" }), "Walk");
  const base = change(plan(1, 2), "d1", { items: [dana, walk] });
  const theirs = change(drag(base, "Dinner with Dana", "d2"), "d1", { items: [rename({ ...walk, duration_min: 90 }, "Long walk")] });
  const { doc } = mergePlans(base, change(base, "d1", { items: [dana, walk, stop("mine")] }), theirs);
  assert.deepEqual(doc.days.map(stops), [["Walk", "mine"], ["a2", "b2", "Dinner with Dana"]]);
  // Nor does one with a key of its own lose it for being there twice, after a clash.
  assert.equal(renamed(walk, "Walk home", change(base, "d2", { items: [walk] })).known_as, "k2");
});

test("two stops that were both called \"Lunch\", swapped between their days by somebody else: neither is lost", () => {
  for (const [x, y] of [[{}, {}], [{ known_as: "d1-1" }, { known_as: "d2-1" }]]) { // a plan from before stops had keys, and one from now
    const made = plan(day(1, { items: [stop("a1"), stop("Lunch", x)] }), day(2, { items: [stop("a2"), stop("Lunch", y)] }));
    const base = retitle(retitle(made, "d1", "Lunch", "Sushi Dai"), "d2", "Lunch", "Ramen");
    const theirs = drag(drag(base, "Sushi Dai", "d2"), "Ramen", "d1");
    const mine = change(base, "d2", { items: [stop("a2, early"), get(base, "d2").items[1]] });
    const r = mergePlans(base, mine, theirs);
    assert.deepEqual(Object.keys(r.held), ["d2"]);
    for (const whose of ["mine", "theirs"]) {
      const all = answer(r, "d2", whose).doc.days.map(stops);
      for (const it of ["Sushi Dai", "Ramen"]) assert.equal(all.flat().filter((s) => s === it).length, 1, `${whose}: ${JSON.stringify(all)}`);
    }
  }
});

test("a new plan's \"Lunch\" on another day isn't the one I had named: mine keeps it", () => {
  const base = retitle(plan(day(1, { items: [stop("Lunch")] }), day(2, { items: [] })), "d1", "Lunch", "Sushi Dai");
  const mine = change(base, "d1", { items: [...get(base, "d1").items, stop("Rest", { known_as: "k1" })] });
  const theirs = plan(blank("n1", 1, { items: [stop("Brunch", { known_as: "n1-0" })] }), blank("n2", 2, { items: [stop("Lunch", { known_as: "n2-0" })] }));
  const r = mergePlans(base, mine, theirs);
  assert.deepEqual([stops(get(r.doc, "n1")), Object.keys(r.held)], [["Sushi Dai", "Rest"], ["n1"]]);
});

test("a stop taken off and put back: the day is as it was, so nobody is asked about it", () => {
  const base = plan(day(1, { items: [stop("a1"), stop("Rest", { known_as: "k1" })] }));
  const theirs = plan(day(1, { items: [stop("a1"), stop("Rest", { known_as: "k2" })] }));
  const mine = change(base, "d1", { items: [stop("a1, early"), get(base, "d1").items[1]] });
  assert.deepEqual(mergePlans(base, mine, theirs), { doc: mine, held: {} });
  assert.deepEqual(mergePlans(base, theirs, mine), { doc: mine, held: {} });
});

test("a day the chat proposes: a stop that was there keeps what it goes by, any other gets its own", () => {
  let n = 0;
  const was = [stop("Lunch", { known_as: "k1" }), stop("Rest"), stop("Dana", { known_as: "Dinner" })];
  const now = rekeyed([stop("Rest"), stop("Lunch", { time: "13:00" }), stop("Lunch"), stop("Walk")], was, () => `new${++n}`);
  assert.deepEqual(now.map((it) => [it.title, it.known_as]), [["Rest", undefined], ["Lunch", "k1"], ["Lunch", "new1"], ["Walk", "new2"]]);
});

test("two stops that look the same, dragged to one day by two people: both are there", () => {
  const lunch = (n) => stop("Lunch", { known_as: `d${n}-1` });
  const base = plan(...[1, 2, 3].map((n) => day(n, { items: [stop(`a${n}`), lunch(n)] })));
  const from = (n) => ({ ...base, days: base.days.map((d) => (d.id === `d${n}` ? { ...d, items: [d.items[0]] } : d.id === "d2" ? { ...d, items: [...d.items, { ...lunch(n), time: "17:00" }] } : d)) });
  const { doc, held } = mergePlans(base, from(1), from(3));
  assert.deepEqual([doc.days.map(stops), held], [[["a1"], ["a2", "Lunch", "Lunch", "Lunch"], ["a3"]], {}]);
  assert.deepEqual(mergePlans(base, from(1), from(1)), { doc: from(1), held: {} }, "the same one, dragged by both");
});

test("a stop both added that looks the same: nothing to choose between, and the saved one is on both screens", () => {
  const base = plan(1);
  const rest = (key) => change(base, "d1", { items: [...get(base, "d1").items, stop("Rest", { known_as: key })] });
  assert.deepEqual(mergePlans(base, rest("mine"), rest("theirs")), { doc: rest("theirs"), held: {} });
  const named = change(rest("mine"), "d1", { items: get(rest("mine"), "d1").items.map((it, i) => (i === 2 ? { ...it, ...renamed(it, "Nap", base) } : it)) });
  assert.deepEqual(Object.keys(mergePlans(base, named, rest("theirs")).held), ["d1"], "with another title there is something to choose");
});

test("a stop on one waiting day in mine and on another in theirs: no two answers leave it on neither", () => {
  const base = plan(1, 2, 3);
  const later = change(base, "d1", { items: [stop("a1", { duration_min: 90 }), stop("b1"), stop("c1")] });
  const mine = change(drag(base, "a1", "d2"), "d2", { items: [stop("b2"), stop("a1", { time: "17:00" }), stop("mine")] });
  // I dragged a1 to d2, they made it longer on d1, and d2 is changed on both sides.
  const both = mergePlans(later, mine, change(later, "d2", { items: [stop("a2"), stop("b2"), stop("c2")] }),
    { held: { d1: { items: get(later, "d1").items }, d2: { items: get(base, "d2").items } } });
  assert.deepEqual(Object.keys(both.held).sort(), ["d1", "d2"]);
  for (const [first, second] of [["d1", "d2"], ["d2", "d1"]]) {
    for (const [x, y] of [["mine", "mine"], ["mine", "theirs"], ["theirs", "mine"], ["theirs", "theirs"]]) {
      let now = answer(both, first, x);
      // What only one of us has isn't given to the other.
      if (second === "d2") assert.deepEqual([stops(get(now.doc, "d2")).includes("c2"), stops(now.held.d2).includes("mine")], [false, false]);
      if (now.held[second]) now = answer(now, second, y);
      assert.deepEqual(now.held, {});
      assert.ok(now.doc.days.flatMap(stops).includes("a1"), `${x} for ${first}, ${y} for ${second}`);
    }
  }
});

test("they take a stop off one day that they have put on another, where a choice waits: it's in my version too", () => {
  const base = plan(1, 2);
  const longer = stop("a1", { duration_min: 90 });
  // Their choice about d1 was still open when they dragged a1 to d2, so for a while it's saved on both.
  const twice = change(base, "d2", { items: [stop("a2"), stop("b2"), longer] });
  const open = mergePlans(base, change(base, "d2", { items: [stop("b2"), stop("mine")] }), twice);
  assert.deepEqual([stops(get(open.doc, "d2")), stops(open.held.d2)], [["b2", "mine"], ["a2", "b2", "a1"]]);
  const now = mergePlans(twice, open.doc, change(twice, "d1", { items: [stop("b1")] }), { held: open.held });
  assert.deepEqual([stops(get(now.doc, "d1")), stops(get(now.doc, "d2"))], [["b1"], ["b2", "mine", "a1"]]);
  // But one that I took off myself doesn't come back into it, and one that they took off is gone.
  const without = mergePlans(twice, change(open.doc, "d1", { items: [stop("b1")] }), change(twice, "d1", { items: [] }), { held: open.held });
  assert.deepEqual(stops(get(without.doc, "d2")), ["b2", "mine"]);
  const off = mergePlans(twice, open.doc, change(change(twice, "d1", { items: [stop("b1")] }), "d2", { items: [stop("a2"), stop("b2")] }), { held: open.held });
  assert.ok(![off.doc, withHeld(off.doc, off.held)].some((p) => p.days.flatMap(stops).includes("a1")));
  // Nor does a "Rest" that I took off come back because they took off my others.
  const rests = plan(...[1, 2, 3].map((n) => day(n, { items: [stop(`a${n}`), stop("Rest")] })));
  const mine = mergePlans(rests, change(rests, "d2", { items: [stop("a2")] }), change(rests, "d2", { items: [stop("Rest"), stop("c2")] }));
  const fewer = change(change(withHeld(mine.doc, mine.held), "d1", { items: [stop("a1")] }), "d3", { items: [stop("a3")] });
  assert.deepEqual(mergePlans(withHeld(mine.doc, mine.held), mine.doc, fewer, { held: mine.held }).doc.days.map(stops), [["a1"], ["a2"], ["a3"]]);
});

test("another stop of the same name isn't the one that was moved", () => {
  const meal = (time, more) => stop("Meal", { time, ...more });
  const listed = (d) => d.items.map((it) => `${it.time} ${it.title}`);
  // They have a Meal on d1, where a choice waits. Mine on d2 is a new one.
  let base = change(plan(1, 2, 3), "d1", { items: [meal("12:00")] });
  let mine = change(change(base, "d1", { items: [stop("rest")] }), "d2", { items: [meal("13:00")] });
  let r = mergePlans(base, mine, change(base, "d3", { summary: "theirs" }), { held: { d1: { items: [meal("12:00")] } } });
  assert.deepEqual([listed(get(r.doc, "d1")), listed(r.held.d1), listed(get(r.doc, "d2"))], [["09:00 rest"], ["12:00 Meal"], ["13:00 Meal"]]);
  // I made the one on d1 shorter, where it stands, and added one to d2.
  base = change(plan(1, 2), "d1", { items: [meal("12:00")] });
  mine = change(change(base, "d1", { items: [meal("12:00", { duration_min: 30 })] }), "d2", { items: [meal("13:00")] });
  r = mergePlans(base, mine, change(base, "d1", { items: [meal("12:00"), stop("rest")] }));
  assert.deepEqual(listed(r.held.d1), ["12:00 Meal", "09:00 rest"]);
  // Of two on d1, I moved the later one: the earlier one stays, at its time.
  base = change(plan(1, 2), "d1", { items: [meal("12:00"), meal("19:00")] });
  mine = change(change(base, "d1", { items: [meal("12:00")] }), "d2", { items: [meal("20:00")] });
  r = mergePlans(base, mine, change(base, "d1", { items: [meal("12:00"), meal("19:00"), stop("rest")] }));
  assert.deepEqual([listed(get(r.doc, "d1")), listed(r.held.d1)], [["12:00 Meal"], ["12:00 Meal", "09:00 rest"]]);
  // I took the one on d1 off, and made the one on d2 shorter, where it stands.
  base = change(change(plan(1, 2), "d1", { items: [meal("12:00")] }), "d2", { items: [meal("13:00")] });
  mine = change(change(base, "d1", { items: [] }), "d2", { items: [meal("13:00", { duration_min: 30 })] });
  r = mergePlans(base, mine, change(base, "d1", { items: [meal("12:00"), stop("rest")] }));
  assert.deepEqual([listed(get(r.doc, "d1")), listed(r.held.d1)], [[], ["12:00 Meal", "09:00 rest"]]);
});

test("the part the cursor is in isn't swapped without asking, the rest of the day is", () => {
  const base = plan(1, 2);
  const theirs = change(base, "d1", { items: [stop("theirs")] });
  let r = mergePlans(base, base, theirs, { inHand: { dayId: "d1", part: "items" } });
  assert.deepEqual([stops(get(r.doc, "d1")), stops(r.held.d1)], [["a1", "b1"], ["theirs"]]);
  r = mergePlans(base, base, theirs, { inHand: { dayId: "d1", part: "summary" } });
  assert.deepEqual([stops(get(r.doc, "d1")), r.held], [["theirs"], {}]);
  // Not even a stop they moved to another day: the next letter would land in the one below it.
  r = mergePlans(base, base, drag(base, "a1", "d2"), { inHand: { dayId: "d1", part: "items" } });
  assert.deepEqual([stops(get(r.doc, "d1")), stops(r.held.d1)], [["a1", "b1"], ["b1"]]);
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
      () => { if (d.items.length) next = drag(next, d.items[rnd(d.items.length)].title, next.days[rnd(next.days.length)].id); },
      () => { if (d.items.length) next = drag(next, d.items[rnd(d.items.length)].title, next.days[rnd(next.days.length)].id); },
      () => { if (d.items.length) d.items[rnd(d.items.length)].duration_min = 65 + rnd(60); },
    ][rnd(9)]();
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
    // What neither of them removed is on some day whichever version is picked, also after another drag.
    const dragged = r.doc.days.find((d) => d.items.length);
    const after = dragged ? drag(r.doc, dragged.items[0].title, r.doc.days[rnd(r.doc.days.length)].id) : r.doc;
    for (const [doc, held] of [[r.doc, r.held], [after, heldAfter(r.held, r.doc, after)]]) {
      for (const p of [doc, withHeld(doc, held)]) {
        const gone = base.days.flatMap(stops).filter((t) => [mine, theirs].every((x) => x.days.flatMap(stops).includes(t)) && !p.days.flatMap(stops).includes(t));
        assert.deepEqual(gone, [], `a stop on no day (${i})`);
      }
    }
    assert.equal(new Set(ids(r.doc)).size, r.doc.days.length, `an id twice (${i})`);
    assert.deepEqual(r.doc.days.map((d) => d.date), r.doc.days.map((d) => d.date).sort(), `out of order (${i})`);
    // The other app reads what was saved and has nothing to add, so the two don't save in turns forever.
    assert.ok(same(mergePlans(theirs, theirs, saved).doc, saved), `never settles (${i})`);
    assert.ok(same(mergePlans(saved, r.doc, saved, { held: r.held }), r), `changes when read again (${i})`);
    // They save once more, and then every open day is answered, one way or the other.
    const more = edit(theirs, "theirs");
    let now = mergePlans(theirs, r.doc, more, { held: r.held });
    for (let open; (open = Object.keys(now.held)).length;) now = answer(now, open[rnd(open.length)], ["mine", "theirs"][rnd(2)]);
    const gone = base.days.flatMap(stops).filter((t) => [mine, theirs, more].every((x) => x.days.flatMap(stops).includes(t)) && !now.doc.days.flatMap(stops).includes(t));
    assert.deepEqual(gone, [], `a stop on no day after the answers (${i})`);
  }
});
