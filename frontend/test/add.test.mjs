// Run: cd frontend && npm test
// Adding something on a bad line (add in api.ts). The server, the line and the clock are stand-ins.
import test, { after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

globalThis.window = globalThis;
globalThis.document = { visibilityState: "visible", addEventListener() {} };
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
mock.timers.enable({ apis: ["setTimeout", "Date"] });

const vite = await createServer({
  root: new URL("..", import.meta.url).pathname, configFile: false, appType: "custom", logLevel: "error",
  server: { middlewareMode: true, watch: null, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
});
const { api } = await vite.ssrLoadModule("/src/api.ts");
const { connection } = await vite.ssrLoadModule("/src/connection.ts");
after(() => vite.close());

const answer = (status, body, headers) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
let keys; // what each request that went out carried
let line; // what happens to it
globalThis.fetch = (url, init) => {
  if (String(url).endsWith("/health")) return Promise.resolve(answer(200, { ok: true }));
  keys.push(init.headers["Idempotency-Key"]);
  return Promise.race([line(), new Promise((_, no) => init.signal?.addEventListener("abort", () => no(new Error("let go"))))]);
};
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
let n = 0;
beforeEach(() => { n++; keys = []; navigator.onLine = true; connection.live(); });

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
