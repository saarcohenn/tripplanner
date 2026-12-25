// Run: cd frontend && npm test
// Requests on a bad line (api.ts): adding something, and reading when nobody asked. The server, the line
// and the clock are stand-ins.
import test, { after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "vite";

globalThis.window = globalThis;
globalThis.document = { visibilityState: "visible", addEventListener() {} };
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
mock.timers.enable({ apis: ["setTimeout", "Date"] });

const vite = await createServer({
  root: new URL("..", import.meta.url).pathname, configFile: false, appType: "custom", logLevel: "error",
  server: { middlewareMode: true, watch: null, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
});
const { api, lastChange, newSession, onUnauthorized, peek, quietly } = await vite.ssrLoadModule("/src/api.ts");
const { connection, readOnly } = await vite.ssrLoadModule("/src/connection.ts");
after(() => vite.close());

const answer = (status, body, headers) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
let keys; // what each request that went out carried
let line; // what happens to it
let up; // whether the server answers its health check
globalThis.fetch = (url, init) => {
  if (String(url).endsWith("/health")) return up ? Promise.resolve(answer(200, { ok: true })) : Promise.reject(new Error("down"));
  keys.push(init.headers["Idempotency-Key"]);
  return Promise.race([line(), new Promise((_, no) => init.signal?.addEventListener("abort", () => no(new Error("let go"))))]);
};
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
let n = 0;
beforeEach(() => { n++; keys = []; up = true; navigator.onLine = true; connection.live(); });

test("tapped again after 10 s without an answer, with no signal left: it may be there, so never \"nothing was changed\"", async () => {
  line = () => new Promise(() => {});
  const first = api.add("/todos", { n }).catch((e) => e);
  await settle();
  mock.timers.tick(11_000);
  navigator.onLine = false;
  const again = api.add("/todos", { n }).catch((e) => e);
  for (const e of [await first, await again]) assert.deepEqual([e.sent, /may not have been saved/.test(e.message)], [true, true]);
  // Back online it goes out under the same key, and the server says it was there.
  navigator.onLine = true;
  line = async () => answer(200, { id: 1 }, { "idempotency-replayed": "true" });
  const before = connection.get().addedBefore;
  assert.deepEqual(await api.add("/todos", { n }), { id: 1 });
  assert.deepEqual([new Set(keys).size, keys.length, connection.get().addedBefore - before], [1, 2, 1]);
});

test("refused before anything went out: nothing was changed, and it says so", async () => {
  navigator.onLine = false;
  const e = await api.add("/todos", { n }).catch((x) => x);
  assert.deepEqual([e.sent, keys.length], [false, 0]);
});

test("two taps are one; the same thing after an answer is a new one", async () => {
  line = async () => answer(200, { id: keys.length });
  const [a, b] = await Promise.all([api.add("/todos", { n }), api.add("/todos", { n })]);
  assert.deepEqual([a, b, keys.length], [{ id: 1 }, { id: 1 }, 1]);
  mock.timers.tick(600);
  await api.add("/todos", { n });
  assert.deepEqual([keys.length, new Set(keys).size], [2, 2]);
});

test("whatever adds something goes out with a key (api.add), and the server looks at it there (once)", () => {
  const read = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => /\.tsx?$/.test(f) && !f.includes(".test."))
    .map((f) => fs.readFileSync(new URL(f, dir), "utf8")).join("\n");
  const [app, server] = ["../src/", "../../backend/src/"].map((dir) => read(new URL(dir, import.meta.url)));
  /** An address in either half as one shape: "/trips/${trip.id}/todos" and "/trips/:id/todos" are the same. */
  const shape = (url) => url.replace(/\$\{(name|kind)\}/g, "*").replace(/\$\{[^}]*\}|:\w+/g, "#");
  const calls = (how) => [...app.matchAll(new RegExp(`api\\.${how}(?:<[^(]*>)?\\(\\s*["\`]([^"\`]+)["\`]`, "g"))].map((m) => shape(m[1]));
  const kinds = [...server.match(/const children[^=]*= \{([^]*?)\n\};/)[1].matchAll(/^ {2}(\w+): \{ table/gm)].map((m) => m[1]);
  const once = [...server.matchAll(/api\.post\((["`])([^"`]+)\1, wrap\(once\(/g)]
    .flatMap((m) => (shape(m[2]).includes("*") ? kinds.map((k) => shape(m[2]).replace("*", k)) : [shape(m[2])]));
  assert.ok(once.length > 8 && calls("add").length > 8, "the search itself still finds them");
  assert.deepEqual(calls("post").filter((u) => once.includes(u)), [], "sent without a key: added twice when its answer is lost");
  assert.deepEqual(calls("add").filter((u) => !once.includes(u)), [], "the server doesn't look at the key here");
});

/** Reads the trip as a phone does that was just taken out: `lose` happens to the first try, and nothing gets
 *  through for two seconds (`gone`: at all). Also what the app showed meanwhile. */
async function readQuietly(lose, { gone = false, ms = 3000 } = {}) {
  keys = [];
  up = false;
  line = async () => (keys.length > 1 ? answer(200, { id: 1 }) : lose());
  const shown = [];
  const stop = connection.subscribe(() => shown.push(connection.get().offline));
  const got = quietly((opts) => api.get("/trips/1", opts)).catch((e) => e);
  for (let t = 1000; t <= ms; t += 1000) { await settle(); mock.timers.tick(1000); up = !gone && t >= 2000; }
  await settle();
  stop();
  return { got: await got, tries: keys.length, shown };
}
const noAnswer = () => { throw new TypeError("Load failed"); };

test("a read nobody asked for, lost once: read again after a moment, and the app doesn't go offline over it", async () => {
  const fine = { got: { id: 1 }, tries: 2, shown: [] };
  assert.deepEqual(await readQuietly(noAnswer), fine);
  const copy = () => answer(200, { id: "old" }, { "x-tp-copy": "1", "x-tp-saved-at": "2026-12-01T08:00:00Z" });
  assert.deepEqual(await readQuietly(copy), fine, "the copy kept for the road is older than what's on screen");
  assert.deepEqual(await readQuietly(() => new Promise(() => {}), { ms: 18_000 }), fine, "no answer in 15 s is none");
});

test("a read nobody asked for, and nothing gets through: then it's offline", async () => {
  const { got, tries, shown } = await readQuietly(noAnswer, { gone: true });
  assert.deepEqual([got.name, tries, shown], ["OfflineError", 1, [true]]);
});

test("the same begun while the app was offline: once it's live again, how that read ends says nothing about it", async () => {
  const live = () => { connection.live(); connection.fresh(); };
  connection.unreachable(null);
  assert.ok(readOnly());
  let end;
  line = () => new Promise((yes) => { end = yes; });
  const copy = () => answer(200, { id: "old" }, { "x-tp-copy": "1", "x-tp-saved-at": "2026-12-01T08:00:00Z" });
  const hanging = peek("/trips");
  await settle();
  live();
  end(copy()); // the service worker has given up on it, and hands out what it has
  await hanging;
  assert.ok(!readOnly());
  // Still offline, it does: the page shows the copy.
  connection.unreachable(null);
  const another = peek("/trips");
  await settle();
  end(copy());
  assert.deepEqual([await another, readOnly()], [{ id: "old" }, true]);
  live();
  // Lost only then: nobody else would ask again, so it goes out once more.
  connection.unreachable(null);
  line = () => new Promise((_, no) => { end = no; });
  const lost = peek("/trips");
  await settle();
  live();
  line = async () => answer(200, { id: 2 });
  end(new Error("lost"));
  assert.deepEqual([await lost, readOnly()], [{ id: 2 }, false]);
});

test("which change was the last that worked goes by when it was made, not by when its answer came", async () => {
  const [ends, make] = [[], (url) => api.put(url, {}).catch((e) => e)];
  line = () => new Promise((yes) => ends.push(yes));
  const at = Date.now();
  const both = [make("/todos/1"), make("/todos/2")]; // one tap: out of a field and onto a box
  await settle();
  mock.timers.tick(300);
  ends[0](answer(404, { error: "not found" }));
  assert.equal((await both[0]).status, 404);
  const refused = Date.now();
  mock.timers.tick(50);
  ends[1](answer(200, {}));
  await both[1];
  assert.equal(lastChange(), at);
  assert.ok(lastChange() < refused, "it was on its way already, so why the other wasn't saved stays on screen");
  mock.timers.tick(1000);
  line = async () => answer(200, {});
  await api.get("/trips");
  assert.equal(lastChange(), at, "a read changes nothing");
  await make("/todos/3");
  assert.equal(lastChange(), Date.now());
});

test("what was sent before somebody else signed in says nothing to them, whatever becomes of it", async (t) => {
  let signedOut = 0;
  t.after(onUnauthorized(() => { signedOut++; }));
  const ended = async (end) => {
    const waiting = [];
    line = () => new Promise((yes, no) => waiting.push({ yes, no }));
    const asked = [api.put("/trips/1", { notes: "typed" }), api.get("/notifications")].map((r) => r.catch((e) => e));
    await settle();
    newSession();
    waiting.forEach(end);
    return (await Promise.all(asked)).map((e) => e.status);
  };
  assert.deepEqual(await ended(({ yes }) => yes(answer(401, { error: "Not authenticated" }))), [401, 401]);
  assert.deepEqual(await ended(({ yes }) => yes(answer(200, { items: ["of the one before"] }))), [401, 401]);
  await ended(({ no }) => no(new Error("lost")));
  assert.deepEqual([signedOut, connection.get().offline], [0, false]);
  // Their own session over: that does count.
  line = async () => answer(401, { error: "Not authenticated" });
  await assert.rejects(api.get("/trips"), { status: 401 });
  assert.equal(signedOut, 1);
});
