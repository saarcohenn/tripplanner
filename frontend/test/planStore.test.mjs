// Run: cd frontend && npm test
// A plan's way to the server on a bad line, and with somebody else saving too. The real store,
// api.ts and merge, loaded through Vite; the server, the line and the clock are stand-ins, so there
// is no browser and no network here.
import test, { after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

globalThis.window = globalThis;
const on = {}; // what the page listens for
globalThis.document = { visibilityState: "visible", addEventListener(what, fn) { on[what] = fn; } };
globalThis.addEventListener = (what, fn) => { on[what] = fn; };
mock.timers.enable({ apis: ["setTimeout"] });

const vite = await createServer({
  root: new URL("..", import.meta.url).pathname, configFile: false, appType: "custom", logLevel: "error",
  server: { middlewareMode: true, watch: null, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
});
const { planStore, plans, reloadApp } = await vite.ssrLoadModule("/src/planStore.ts");
const { mayReplan } = await vite.ssrLoadModule("/src/plan.ts");
const { connection } = await vite.ssrLoadModule("/src/connection.ts");
after(() => vite.close());

const day = (n) => ({ id: `d${n}`, date: `2026-12-0${n}`, city: "Tokyo", wake_time: "08:00", summary: `Day ${n}`, items: [] });
const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const said = (s) => s.view.doc.days.map((d) => d.summary);
const change = (doc, n, patch) => ({ ...doc, days: doc.days.map((d) => (d.id === `d${n}` ? { ...d, ...patch } : d)) });

let row; // the server's plan
let puts; // what reached the server, in order: the first day's summary
let line; // what happens to a save on its way: line(save) returns the answer, or throws, or never ends
let reads;
let asked; // how often the health check was
let out; // the last request's signal
let kept; // whether it may outlive the page
const stored = () => JSON.parse(row.plan_json).days.map((d) => d.summary);
/** The server's rule for a save (routes.ts). `versions: false` is a server from before it had any. */
function save({ plan, base, mode, save }, { versions = true } = {}) {
  puts.push(plan.days[0].summary);
  if (versions && (base?.id !== row.id || base?.revision !== row.revision)) return answer(409, { error: "changed", plan: row });
  row = { ...row, mode, plan_json: JSON.stringify(plan), ...(versions ? { revision: row.revision + 1, saves: [...others(save), save].join(" ") } : {}) };
  return answer(200, row);
}
/** The names of other apps' saves: of each app only the last one is kept. */
const others = (save) => (row.saves ?? "").split(" ").filter((n) => n && n.split("-")[0] !== save.split("-")[0]);
const theySave = (n, patch) => { row = { ...row, revision: row.revision + 1, plan_json: JSON.stringify(change(JSON.parse(row.plan_json), n, patch)) }; };
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith("/health")) { asked++; return answer(200, { ok: true }); }
  out = init.signal;
  kept = init.keepalive;
  const done = Promise.resolve().then(() => line(JSON.parse(init.body)));
  done.catch(() => {});
  return Promise.race([done, new Promise((_, no) => init.signal?.addEventListener("abort", () => no(new Error("timed out"))))]);
};
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
/** Lets `ms` pass, in small steps, with whatever is due happening on the way. */
async function pass(ms) { for (let t = 0; t < ms; t += 100) { mock.timers.tick(Math.min(100, ms - t)); await settle(); } }

let trip = 0;
/** A phone with the plan open. Each test gets a trip of its own. */
function open(first = { id: 1, revision: 1 }) {
  row = { ...first, plan_json: JSON.stringify({ days: [day(1), day(2), day(3)] }) };
  const s = planStore(++trip);
  s.adopt(row);
  return s;
}
const type = (s, n, summary) => s.edit(change(s.view.doc, n, { summary }));
beforeEach(() => {
  plans.clear();
  connection.live();
  puts = []; reads = 0; asked = 0; line = (body) => save(body);
  plans.onReread(async (id) => { reads++; planStore(id).adopt(row); });
});

test("quick edits on a slow line: one save at a time, in order, and the last one counts", async () => {
  const s = open();
  let out = 0, most = 0;
  line = async (body) => { most = Math.max(most, ++out); await new Promise((r) => setTimeout(r, 3000)); out--; return save(body); };
  for (const text of ["a", "ab", "abc"]) { type(s, 1, text); await pass(800); }
  assert.equal(s.view.status, "saving");
  await pass(8000);
  assert.deepEqual([puts, most, stored()[0], s.view.status, reads], [["a", "abc"], 1, "abc", "saved", 1]);
  assert.match(row.saves, /^\w+-\d+$/, "known by app and number, so the plan needs to keep only the last one");
});

test("a plan edited by hand is only replaced when asked to, also with auto re-planning on", async () => {
  const s = open({ id: 1, revision: 1, mode: "llm" });
  assert.deepEqual([mayReplan("1", row.mode), mayReplan("0", row.mode)], [true, false]);
  type(s, 1, "mine");
  await pass(600);
  assert.equal(mayReplan("1", row.mode), false);
});

test("the app is put away or closed right after a change: it goes at once, and may outlive the page", async () => {
  for (const leave of [() => { document.visibilityState = "hidden"; on.visibilitychange(); }, () => on.pagehide()]) {
    const s = open();
    puts = [];
    type(s, 1, "last words");
    leave();
    await settle(); // no time passes: a phone may never run the page again
    document.visibilityState = "visible";
    assert.deepEqual([puts, kept, stored()[0]], [["last words"], true, "last words"]);
  }
});

test("closed right after typing, with somebody else's save waiting for the cursor to leave: both are stored", async () => {
  const s = open();
  s.hold("d1", "summary");
  theySave(3, { summary: "theirs" });
  s.announced({ id: row.id, revision: row.revision });
  await pass(100); // read, and kept back
  type(s, 1, "last words");
  line = (body) => { line = () => { throw new Error("only one request gets out of a page that closes"); }; return save(body); };
  on.pagehide();
  await settle();
  assert.deepEqual([puts, stored()], [["last words"], ["last words", "Day 2", "theirs"]]);
});

test("put away with the cursor in a list and nothing typed: that list isn't swapped for somebody else's meanwhile", async () => {
  const s = open();
  s.hold("d1", "items");
  theySave(1, { items: [{ title: "theirs" }] });
  s.announced({ id: row.id, revision: row.revision });
  await pass(100);
  on.pagehide();
  await settle();
  assert.deepEqual([s.view.doc.days[0].items, puts], [[], []]);
  s.release();
  await pass(1000);
  assert.deepEqual(s.view.doc.days[0].items, [{ title: "theirs" }]);
});

test("Reload tapped again and again while a save hangs: it asks once", async () => {
  const s = open();
  let questions = 0;
  window.confirm = () => { questions++; return false; };
  line = () => new Promise(() => {});
  type(s, 1, "mine");
  for (let i = 0; i < 3; i++) { void reloadApp(); await pass(800); }
  await pass(5000);
  assert.equal(questions, 1);
  void reloadApp();
  await pass(5000);
  assert.equal(questions, 2, "and it can be tapped again after a no");
});

test("a save made on an older version: both changes end up stored, and nobody is asked", async () => {
  const s = open();
  theySave(3, { summary: "theirs" });
  type(s, 1, "mine");
  await pass(600);
  assert.deepEqual([stored(), said(s), s.view.held, s.view.status], [["mine", "Day 2", "theirs"], ["mine", "Day 2", "theirs"], {}, "saved"]);
});

test("the same part changed by both: theirs stays stored until one is picked", async () => {
  for (const [whose, want] of [["mine", "mine"], ["theirs", "theirs"]]) {
    const s = open();
    theySave(1, { summary: "theirs" });
    type(s, 1, "mine");
    type(s, 2, "also mine");
    await pass(600);
    assert.deepEqual([stored(), said(s), s.view.held], [["theirs", "also mine", "Day 3"], ["mine", "also mine", "Day 3"], { d1: { summary: "theirs" } }]);
    s.choose("d1", whose);
    await pass(100);
    assert.deepEqual([stored()[0], said(s)[0], s.view.held], [want, want, {}]);
  }
});

test("an answer lost, or cut off halfway: the same save goes again first, without a word", async () => {
  for (const lose of [
    () => { throw new TypeError("Load failed"); },
    (r) => r.text().then((t) => new Response(t.slice(0, 40), { headers: { "content-type": "application/json" } })),
  ]) {
    const s = open();
    puts = [];
    const shown = new Set();
    s.subscribe(() => shown.add(s.view.status));
    const stop = connection.subscribe(() => shown.add("offline"));
    let first = true;
    line = (body) => { const r = save(body); if (first) { first = false; type(s, 1, "one two"); return lose(r); } return r; };
    type(s, 1, "one");
    await pass(3000);
    assert.deepEqual([puts, stored()[0], said(s), s.view.held, s.view.status], [["one", "one", "one two"], "one two", ["one two", "Day 2", "Day 3"], {}, "saved"]);
    assert.deepEqual([...shown], ["saving", "saved"], "offline, or an error, would close the field being typed in");
    stop();
  }
});

test("a save without an answer got there or not: the server knows, so nobody is asked about their own change", async () => {
  for (const landed of [true, false]) {
    const s = open();
    const lose = (body) => { if (landed) save(body); throw new TypeError("Load failed"); };
    line = lose;
    type(s, 1, "one");
    await pass(700);
    // Somebody saves on top of it, and the same words are edited on here.
    theySave(1, { items: [{ title: "theirs" }] });
    if (landed) theySave(1, { summary: "one, and theirs" });
    line = (body) => save(body);
    type(s, 2, "two");
    await pass(3000);
    assert.deepEqual([stored(), s.view.doc.days[0].items.length, s.view.held, s.view.status], [[landed ? "one, and theirs" : "one", "two", "Day 3"], 1, {}, "saved"]);
  }
});

test("a change taken back while its save has no answer stays taken back", async () => {
  const s = open();
  line = (body) => { save(body); throw new TypeError("Load failed"); };
  const before = s.view.doc;
  type(s, 1, "a mistake");
  await pass(600);
  s.edit(before);
  s.adopt(row); // the trip is read again meanwhile
  line = (body) => save(body);
  await pass(5000);
  assert.deepEqual([said(s)[0], stored()[0], s.view.held, s.view.status], ["Day 1", "Day 1", {}, "saved"]);
});

test("a save the browser sent twice by itself: the second is refused over the first, and nobody is asked", async () => {
  const s = open();
  line = (body) => { save(body); type(s, 1, "one two"); line = (b) => save(b); return save(body); };
  type(s, 1, "one");
  await pass(3000);
  assert.deepEqual([stored()[0], said(s)[0], s.view.held, s.view.status], ["one two", "one two", {}, "saved"]);
});

test("somebody else first, again and again: mine goes in all the same, on top of theirs", async () => {
  const s = open();
  let n = 0;
  line = (body) => { if (n++ < 8) theySave(3, { summary: `theirs ${n}` }); return save(body); };
  type(s, 1, "mine");
  await pass(2000);
  assert.deepEqual([stored(), s.view.status], [["mine", "Day 2", "theirs 8"], "saved"]);
});

test("a stop dragged onto a day that waits for a choice is there whichever version is picked", async () => {
  for (const whose of ["mine", "theirs"]) {
    const s = open();
    const [a, b, c] = ["a", "b", "c"].map((title) => ({ title, time: "09:00" }));
    s.edit(change(s.view.doc, 1, { items: [a] }));
    await pass(600);
    theySave(2, { items: [b] });
    s.edit(change(s.view.doc, 2, { items: [c] }));
    await pass(600);
    assert.deepEqual(Object.keys(s.view.held), ["d2"]);
    s.edit(change(change(s.view.doc, 1, { items: [] }), 2, { items: [c, { ...a, time: "17:00" }] }));
    await pass(600);
    s.choose("d2", whose);
    await pass(600);
    const titles = JSON.parse(row.plan_json).days.map((d) => d.items.map((it) => it.title));
    assert.deepEqual(titles.slice(0, 2), [[], [whose === "mine" ? "c" : "b", "a"]]);
  }
});

test("a new plan without the day that waited for a choice: my version stays, and is saved", async () => {
  const s = open();
  theySave(3, { summary: "theirs" });
  type(s, 3, "mine");
  await pass(600);
  assert.deepEqual(s.view.held, { d3: { summary: "theirs" } });
  row = { id: 2, revision: 1, plan_json: JSON.stringify({ days: [{ ...day(1), id: "n1" }] }) };
  s.adopt(row);
  await pass(600);
  assert.deepEqual([said(s), stored(), s.view.held, s.view.status], [["Day 1", "mine"], ["Day 1", "mine"], {}, "saved"]);
});

test("a save that landed without its answer: found out, and the trip is read again", async () => {
  const s = open();
  let first = true;
  line = (body) => { const r = save(body); if (first) { first = false; throw new TypeError("Load failed"); } return r; };
  type(s, 1, "one");
  await pass(2000);
  assert.deepEqual([puts, stored()[0], s.view.status, s.view.held, reads], [["one", "one"], "one", "saved", {}, 1]);
});

test("a save that hangs is given up, and what was typed after it goes", async () => {
  const s = open();
  let first = true;
  line = (body) => (first ? ((first = false), new Promise(() => {})) : save(body));
  type(s, 1, "hangs");
  await pass(1000);
  type(s, 1, "after it");
  await pass(28_000);
  assert.deepEqual(puts, []);
  await pass(3000);
  assert.deepEqual([stored()[0], s.view.status], ["after it", "saved"]);
});

test("saves that never get through, with everything else working, wait longer each time", async () => {
  for (const stuck of [
    () => { throw new TypeError("Load failed"); },
    () => new Response("<h1>Blocked</h1>", { status: 403, headers: { "content-type": "text/html" } }), // turned away by a proxy
  ]) {
    const s = open();
    let tries = 0;
    line = () => { tries++; return stuck(); };
    type(s, 1, "stuck");
    await pass(120_000);
    assert.ok(tries >= 4 && tries <= 8, `${tries} tries in two minutes`);
    assert.deepEqual([said(s)[0], s.view.status], ["stuck", "error"]);
    line = (body) => save(body);
    await pass(61_000);
    assert.deepEqual([stored()[0], s.view.status], ["stuck", "saved"]);
  }
});

test("a server without versions (a release taken back): an answer lost is sent again once", async () => {
  const s = open({ id: 1 });
  let first = true;
  line = (body) => { const r = save(body, { versions: false }); if (first) { first = false; throw new TypeError("Load failed"); } return r; };
  type(s, 1, "one");
  await pass(5000);
  assert.deepEqual([puts, stored()[0], s.view.status], [["one", "one"], "one", "saved"]);
});

test("a read that set out before a save, or the copy kept for the road, replaces nothing", async () => {
  const s = open();
  const before = row;
  type(s, 1, "newer");
  s.adopt(before);
  assert.equal(said(s)[0], "newer");
  await pass(600);
  s.adopt(before);
  assert.deepEqual([said(s)[0], stored()[0]], ["newer", "newer"]);
});

test("somebody else's save is read once, and not while the cursor is in that part of the day", async () => {
  const s = open();
  theySave(1, { items: [{ title: "theirs" }] });
  s.announced({ id: row.id, revision: row.revision });
  await pass(100);
  assert.deepEqual([reads, s.view.doc.days[0].items.length], [1, 1]);
  s.hold("d1", "items");
  theySave(1, { items: [] });
  s.announced({ id: row.id, revision: row.revision });
  await pass(2000);
  assert.equal(s.view.doc.days[0].items.length, 1, "it waits");
  s.release();
  await pass(500);
  assert.deepEqual([reads, s.view.doc.days[0].items.length], [2, 0]);
  plans.onReread(async () => { reads++; }); // answers that stay behind what was announced
  s.announced({ id: row.id, revision: row.revision + 1 });
  await pass(5000);
  assert.equal(reads, 3, "asked once, not round and round");
});

test("somebody else saved, and it couldn't be read: asked for again in a while, by App once it's offline", async () => {
  const s = open();
  const read = async (id) => { reads++; planStore(id).adopt(row); };
  const lost = async () => { reads++; throw new Error("no answer"); };
  plans.onReread(lost);
  theySave(2, { summary: "theirs" });
  s.announced({ id: row.id, revision: row.revision });
  await pass(19_000);
  assert.equal(reads, 1, "not round and round");
  await pass(20_000);
  assert.deepEqual([reads, said(s)[1]], [2, "Day 2"]);
  connection.unreachable(null);
  await pass(60_000);
  assert.equal(reads, 2, "offline, that's up to App");
  connection.live();
  s.announced({ id: row.id, revision: row.revision });
  plans.onReread(read);
  await pass(21_000);
  assert.deepEqual([reads, said(s)[1]], [4, "theirs"]);
  await pass(60_000);
  assert.equal(reads, 4);
});

test("no longer allowed to edit: said once, never sent again, and one tap back to the saved plan", async () => {
  const s = open();
  line = () => { puts.push("refused"); return answer(403, { error: "You have view-only access to this trip" }); };
  type(s, 1, "mine");
  await pass(600);
  assert.deepEqual([s.view.error.message, s.view.error.refused], ["You have view-only access to this trip", true]);
  await plans.flush();
  s.adopt(row); // the trip is read again
  await pass(60_000);
  assert.deepEqual(puts, ["refused"]);
  s.discard();
  assert.deepEqual([said(s)[0], s.view.error], ["Day 1", null]);
});

test("the trip is gone: nothing waits to be saved any more, and App reads what's left", async () => {
  const s = open();
  line = () => answer(404, { error: "Trip not found" });
  type(s, 1, "mine");
  await pass(600);
  assert.deepEqual([s.pending(), said(s)[0], reads], [false, "Day 1", 1]);
});

test("signed out: nothing is left, and an answer that comes late brings nothing back", async () => {
  const s = open();
  line = async (body) => { await new Promise((r) => setTimeout(r, 2000)); return save(body); };
  type(s, 1, "mine");
  await pass(600);
  plans.clear();
  assert.ok(out.aborted, "its late 401 would sign out whoever logs in next");
  await pass(3000);
  assert.equal(planStore(trip).view.doc, null);
  assert.equal(reads, 0);
});
