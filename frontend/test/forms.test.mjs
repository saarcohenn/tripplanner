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
const { saveField, forgetForms } = await vite.ssrLoadModule("/src/forms.ts");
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
globalThis.fetch = async (_url, init) => {
  sent++;
  const body = JSON.parse(init.body);
  if (held?.[body.notes]) await held[body.notes];
  return put(body);
};
globalThis.confirm = (question) => { asked.push(question); return yes; };
beforeEach(() => { forgetForms(); row = { notes: "old", cost: 100 }; asked = []; yes = true; sent = 0; held = null; });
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

test("any other refusal is passed on, and a choice from a list replaces what's there as it always did", async () => {
  await saveField("/bookings/1", { cost: 5 });
  assert.equal(row.cost, 5);
  const was = globalThis.fetch;
  globalThis.fetch = async () => answer(403, { error: "You have view-only access to this trip" });
  await assert.rejects(save("mine", "old"), { status: 403 });
  globalThis.fetch = was;
  assert.deepEqual(asked, []);
});
