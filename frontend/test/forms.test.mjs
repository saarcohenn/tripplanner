// Run: cd frontend && npm test
// A field that is saved when it's left (saveField in forms.ts), with somebody else saving the same one.
// The server is a stand-in with the rule of PUT in routes.ts, and so is the question.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

globalThis.window = globalThis;
globalThis.document = { visibilityState: "visible", addEventListener() {} };
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });

const vite = await createServer({
  root: new URL("..", import.meta.url).pathname, configFile: false, appType: "custom", logLevel: "error",
  server: { middlewareMode: true, watch: null, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
});
const { saveField, tripForm, keepForm, leaveForm, forgetForms } = await vite.ssrLoadModule("/src/forms.ts");
after(() => vite.close());

let row; // what the server has
let asked; // the questions
let yes; // the answer to them
let sent; // how many requests went out
const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function put({ was = {}, ...fields }) {
  const same = (a, b) => String(a ?? "") === String(b ?? "");
  const theirs = Object.keys(fields).filter((f) => f in was && !same(row[f], was[f]) && !same(row[f], fields[f]));
  if (theirs.length) return answer(409, { error: "Somebody else changed this meanwhile.", fields: theirs, now: row });
  row = { ...row, ...fields };
  return answer(200, row);
}
/** Requests that are held back until they're let go, by the text in them. */
let held;
/** What else reaches the server just before each request, one after the other. */
let before;
globalThis.fetch = async (_url, init) => {
  sent++;
  const text = before.shift();
  if (text) row.notes = text;
  const body = JSON.parse(init.body);
  if (held?.[body.notes]) await held[body.notes];
  return put(body);
};
globalThis.confirm = (question) => { asked.push(question); return yes; };
beforeEach(() => { forgetForms(); row = { notes: "old", cost: 100 }; asked = []; yes = true; sent = 0; held = null; before = []; });
const save = (text, was) => saveField("/bookings/1", { notes: text }, { notes: was });

test("nobody else was there: saved, without a question", async () => {
  await save("mine", "old");
  await save("", "mine");
  assert.deepEqual([row.notes, asked, sent], ["", [], 2]);
});

test("somebody else wrote in the same field: the question names both, and only a yes replaces theirs", async () => {
  row.notes = "theirs";
  yes = false;
  await save("mine", "old");
  assert.deepEqual([row.notes, asked.length, sent], ["theirs", 1, 1]);
  assert.match(asked[0], /^Somebody else changed this meanwhile\. Replace it with yours\?[^]*Theirs: theirs[^]*Yours: mine$/);
  yes = true;
  await save("mine again", "old");
  assert.deepEqual([row.notes, asked.length], ["mine again", 2]);
  // Another field of the same booking isn't asked about.
  row.notes = "theirs";
  await saveField("/bookings/1", { cost: 120 }, { cost: "100" });
  assert.deepEqual([row, asked.length], [{ notes: "theirs", cost: 120 }, 2]);
});

test("my own save, still on its way or overtaken by my next one, isn't somebody else's", async () => {
  let letGo;
  held = { one: new Promise((r) => { letGo = r; }) };
  const first = save("one", "old");
  await save("one two", "one"); // typed over the first, which hasn't arrived
  assert.equal(row.notes, "one two");
  letGo();
  await first;
  assert.deepEqual([row.notes, asked], ["one two", []]);
  // Typed one way, stored another: a price of 1e3.
  await saveField("/bookings/1", { cost: 1000 }, { cost: "100" });
  await saveField("/bookings/1", { cost: 1200 }, { cost: "1e3" });
  assert.deepEqual([row.cost, asked], [1200, []]);
});

test("what stood there earlier, put back by somebody else, is theirs", async () => {
  yes = false;
  await save("one", "old");
  await save("two", "one");
  for (const earlier of ["one", "old"]) {
    row.notes = earlier;
    asked = [];
    await save("three", "two");
    assert.deepEqual([row.notes, asked.length], [earlier, 1]);
  }
  // Not the last one stored, though: the page may not have read that yet.
  row.notes = "two";
  asked = [];
  await save("four", "one");
  assert.deepEqual([row.notes, asked], ["four", []]);
});

test("saves that keep crossing: my own are never called somebody else's, and theirs are asked about each time", async () => {
  held = { one: new Promise(() => {}), two: new Promise(() => {}) };
  void save("one", "old");
  void save("two", "one");
  before = ["", "one", "two"]; // both on their way, and stored only while the third is refused and sent again
  await save("three", "two");
  assert.deepEqual([row.notes, asked, sent], ["three", [], 6]);
  before = ["theirs", "theirs too"];
  await save("four", "three");
  assert.deepEqual([row.notes, asked.map((q) => /Theirs: (.*)/.exec(q)[1])], ["four", ["theirs", "theirs too"]]);
  // Mine was stored, and then somebody put back what had been there before it.
  forgetForms();
  asked = [];
  row.notes = "old";
  void save("one", "old");
  before = ["one", "old"];
  await save("five", "x");
  assert.deepEqual([row.notes, asked.map((q) => /Theirs: (.*)/.exec(q)[1])], ["five", ["old"]]);
});

test("a server that refuses again and again: the app stops and says what it said", async () => {
  before = Array.from({ length: 50 }, (_, i) => `theirs ${i}`);
  await assert.rejects(save("mine", "old"), { status: 409, message: "Somebody else changed this meanwhile." });
  assert.ok(sent < 10, `${sent} requests`);
});

test("a trip's form outlives its page until what it sent is stored and read again", () => {
  const detail = { trip: { id: 1, notes: "" } };
  const form = tripForm(detail);
  form.form = { id: 1, notes: "typed" };
  assert.notEqual(tripForm(detail), form); // nothing sent: what was typed goes with the page, as ever
  form.sent.push({ mine: { notes: "typed" }, over: detail.trip });
  keepForm(form);
  const again = { trip: { id: 1, notes: "theirs" } };
  assert.deepEqual([tripForm(detail), tripForm(again)], [form, form]); // on its way, or it didn't work
  form.stored = 0;
  assert.equal(tripForm(detail), form); // the trip on screen doesn't have it yet
  assert.deepEqual([tripForm(again).form.notes, tripForm(again).sent], ["theirs", []]);
  form.stored = -1;
  assert.notEqual(tripForm({ trip: { id: 2 } }), form);
  forgetForms(); // signed out
  assert.notEqual(tripForm(detail), form);
});

test("a trip's form that wasn't to replace somebody else's text goes with its page, and comes back once if that was left", () => {
  const [detail, again] = [{ trip: { id: 1, notes: "" } }, { trip: { id: 1, notes: "theirs" } }];
  const form = tripForm(detail);
  const send = () => { form.sent.push({ mine: { notes: "mine" }, over: detail.trip }); keepForm(form); };
  send();
  leaveForm(form); // while it's on its way
  form.givenUp = 0; // the question came on another page
  assert.equal(tripForm(again), form);
  leaveForm(form);
  assert.equal(tripForm(again).form.notes, "theirs");
  send(); // put together by hand, and that didn't work
  leaveForm(form);
  assert.equal(tripForm(again), form);
});

test("a trip's form that is stored and on screen goes with its page, and what was begun in it since goes too", () => {
  const [detail, again] = [{ trip: { id: 1, notes: "", budget: 1000 } }, { trip: { id: 1, notes: "mine", budget: 1000 } }];
  const form = tripForm(detail);
  form.sent.push({ mine: { notes: "mine" }, over: detail.trip });
  keepForm(form);
  form.stored = 0;
  leaveForm(form); // the trip on screen doesn't have it yet
  assert.equal(tripForm(detail), form);
  form.seed = { detail: again, from: again.trip }; // now it does
  form.form = { ...again.trip, notes: "mine, and a slip", budget: "" }; // never sent
  leaveForm(form);
  assert.deepEqual(tripForm(again).form, again.trip, "or the next save would have sent them along");
});

test("a trip's form left while something it sent isn't stored: only what was sent comes back", () => {
  const detail = { trip: { id: 1, notes: "", budget: 1000 } };
  const form = tripForm(detail);
  form.sent.push({ mine: { notes: "mine" }, over: detail.trip });
  keepForm(form);
  form.form = { ...detail.trip, notes: "mine, and more", budget: "" }; // the answer got lost, then this
  leaveForm(form);
  const back = tripForm(detail);
  assert.deepEqual([back.form, back.seed.from], [{ id: 1, notes: "mine, and more", budget: 1000 }, detail.trip]);
  back.givenUp = 0;
  leaveForm(back);
  assert.deepEqual(tripForm(detail).form, detail.trip);
});

test("any other refusal is passed on, and a choice from a list replaces what's there as it always did", async () => {
  await saveField("/bookings/1", { cost: 5 });
  assert.equal(row.cost, 5);
  const was = globalThis.fetch;
  globalThis.fetch = async () => answer(403, { error: "You have view-only access to this trip" });
  await assert.rejects(save("mine", "old"), { status: 403 });
  globalThis.fetch = was;
  assert.deepEqual(asked, []);
});
