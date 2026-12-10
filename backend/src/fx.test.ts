// Run: cd backend && npm test   (type-checks with tsconfig.test.json, then runs every src/**/*.test.ts)
// No network: a throwaway HTTP server stands in for Frankfurter and open.er-api, and FX_*_URL point
// at it before fx.ts is imported (it reads them once, at load). The database goes to a fresh temp
// dir whatever DATA_DIR says, so a test run never writes into real data.
//
// Order matters below: fx.ts keeps its cooldowns and per-minute budgets in memory, so the tests
// that park an upstream run last.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tripplanner-fx-test-"));
process.env.DATA_DIR = dataDir;

const today = new Date().toISOString().slice(0, 10);
const addDays = (s: string, n: number) =>
  new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

let calls: string[] = [];
let down = false;
const unpublished = new Set<string>(); // business days whose fixing isn't out yet
const BASES = ["ILS", "EUR", "JPY", "USD", "GBP"];
// JPY per ILS: 40 on every business day unless listed here. Weekends, and 3 Apr / 6 Apr 2026 (Good
// Friday, Easter Monday), have no fixing.
const SPECIAL: Record<string, number> = {
  "2026-04-02": 41, "2026-04-07": 42,
  "2026-12-03": 43, "2026-12-04": 44, "2026-12-07": 45, "2026-12-08": 46,
};
const CLOSED = new Set(["2026-04-03", "2026-04-06"]);
const isFixing = (d: string) => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()) && !CLOSED.has(d);

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://x");
  calls.push(url.pathname);
  if (down) { res.writeHead(503).end("{}"); return; }
  if (url.pathname === "/v1/currencies") { res.end(JSON.stringify(Object.fromEntries(BASES.map((b) => [b, b])))); return; }
  // An upstream that moved: if this were followed, the request would succeed against /v6/latest/ILS.
  if (url.pathname === "/v6/latest/RDR") { res.writeHead(302, { location: "/v6/latest/ILS" }).end(); return; }
  // Codes starting with Q are ones today's source doesn't know, answered the way open.er-api does.
  if (url.pathname.startsWith("/v6/latest/Q")) { res.writeHead(404).end('{"result":"error","error-type":"unsupported-code"}'); return; }
  if (url.pathname.startsWith("/v6/latest/")) {
    res.end(JSON.stringify({ result: "success", time_last_update_unix: 1765238400, rates: { ILS: 1, JPY: 41.6 } }));
    return;
  }
  const m = url.pathname.match(/^\/v1\/(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/);
  const base = url.searchParams.get("base") || "";
  if (!m || !BASES.includes(base)) { res.writeHead(404).end('{"message":"not found"}'); return; }
  const rates: Record<string, { JPY: number }> = {};
  for (let d = m[1]; d <= m[2]; d = addDays(d, 1)) if (isFixing(d) && !unpublished.has(d)) rates[d] = { JPY: SPECIAL[d] ?? 40 };
  res.end(JSON.stringify({ amount: 1, base, rates }));
});

let fx: typeof import("./fx.js");
before(async () => {
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as AddressInfo).port;
  process.env.FX_HISTORY_URL = `http://127.0.0.1:${port}/v1`;
  process.env.FX_LATEST_URL = `http://127.0.0.1:${port}/v6/latest`;
  fx = await import("./fx.js");
});
after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("dates are real calendar days", () => {
  assert.equal(fx.isIsoDate("2026-12-05"), true);
  assert.equal(fx.isIsoDate("2026-02-30"), false);
  assert.equal(fx.isIsoDate("5/12/2026"), false);
});

test("windows: one per cluster, a week of slack each side, never past today", () => {
  const w = fx.planWindows(["2026-05-20", "2026-12-01", "2026-12-08"], "2026-12-09");
  assert.deepEqual(w.map((x) => [x.from, x.to]), [["2026-05-13", "2026-05-27"], ["2026-11-24", "2026-12-09"]]);
});

test("a weekend takes Friday's fixing and is final; a day with no later fixing is provisional", () => {
  const r = fx.resolve({ "2026-12-04": { JPY: 44 }, "2026-12-07": { JPY: 45 } }, ["2026-12-05", "2026-12-07", "2026-12-08"]);
  assert.deepEqual(r.get("2026-12-05"), { rate_date: "2026-12-04", rates: { JPY: 44 }, final: true });
  assert.equal(r.get("2026-12-07")?.final, true);
  assert.deepEqual(r.get("2026-12-08"), { rate_date: "2026-12-07", rates: { JPY: 45 }, final: false });
});

test("Easter: Good Friday and Easter Monday fall back to Maundy Thursday; second ask is cached", async () => {
  calls = [];
  const h = await fx.getHistory("ILS", ["2026-04-03", "2026-04-06"], ["JPY"]);
  assert.equal(h.status, "ok");
  assert.deepEqual(h.days["2026-04-06"], { rate_date: "2026-04-02", rates: { JPY: 41 } });
  const n = calls.length;
  await fx.getHistory("ILS", ["2026-04-03", "2026-04-06"], ["JPY"]);
  assert.equal(calls.length, n, "served from SQLite");
});

test("concurrent asks for the same days make one upstream call", async () => {
  calls = [];
  await Promise.all([1, 2, 3, 4].map(() => fx.getHistory("ILS", ["2026-12-04", "2026-12-05"], ["JPY"])));
  assert.equal(calls.filter((p) => p.includes("..")).length, 1);
});

test("dates more than ten years back are missing, marked too old, and never asked for", async () => {
  calls = [];
  const [y, m, d] = today.split("-").map(Number);
  const tenYears = new Date(Date.UTC(y - 10, m - 1, d)).toISOString().slice(0, 10);
  const older = addDays(tenYears, -1);
  const h = await fx.getHistory("ILS", [older, "1990-05-01"], ["JPY"]);
  assert.deepEqual(h, { status: "none", days: {}, missing: ["1990-05-01", older], too_old: ["1990-05-01", older] });
  assert.equal(calls.length, 0, "nothing went upstream");

  // Ten years to the day is still served, and a too-old date next to it doesn't make the answer partial.
  const edge = await fx.getHistory("ILS", [tenYears, older], ["JPY"]);
  assert.equal(edge.status, "ok");
  assert.ok(edge.days[tenYears]);
  assert.deepEqual(edge.too_old, [older]);
  assert.equal(calls.filter((p) => p.includes("..")).length, 1);
});

test("one account can't use up the minute's history budget for everyone", async () => {
  calls = [];
  // 18 past days, each more than 92 days from the next: one upstream window apiece, six per call.
  // EUR as the base, so nothing the ILS tests cached can stand in for a window.
  const spread = Array.from({ length: 18 }, (_, i) => addDays(today, -200 - i * 100)).sort();
  const windows = () => calls.filter((p) => p.includes("..")).length;

  const first = await fx.getHistory("EUR", spread.slice(0, 6), ["JPY"], "alice");
  const second = await fx.getHistory("EUR", spread.slice(6, 12), ["JPY"], "alice");
  assert.equal(first.status, "ok");
  assert.equal(second.status, "ok");
  assert.equal(windows(), 12);

  // Alice's 12 are spent: her next days come back missing, not as an error, and nothing is fetched.
  const third = await fx.getHistory("EUR", spread.slice(12), ["JPY"], "alice");
  assert.equal(third.status, "unavailable");
  assert.deepEqual(third.days, {});
  assert.deepEqual(third.missing, spread.slice(12));
  assert.equal(windows(), 12);

  // Bob still gets his, inside the same minute.
  const bob = await fx.getHistory("EUR", [spread[12]], ["JPY"], "bob");
  assert.equal(bob.status, "ok");
  assert.ok(bob.days[spread[12]]);
  assert.equal(windows(), 13);
});

test("a day whose own fixing isn't out yet is marked provisional, fresh and from the cache", async () => {
  // USD as the base, so nothing cached above answers for it.
  const settled = addDays(today, -10);
  unpublished.add(today);
  try {
    const h = await fx.getHistory("USD", [settled, today], ["JPY"], "dave");
    assert.equal(h.status, "ok");
    assert.equal(h.days[today].provisional, true);
    assert.ok(h.days[today].rate_date < today, "the latest fixing so far stands in");
    assert.equal("provisional" in h.days[settled], false);
    const again = await fx.getHistory("USD", [settled, today], ["JPY"], "dave");
    assert.deepEqual(again.days, h.days);
  } finally {
    unpublished.delete(today);
  }
});

test("past the window cap, the newest days are fetched and the oldest wait", async () => {
  calls = [];
  // Eight clusters more than 92 days apart: recent days and seven older one-off purchases. GBP as
  // the base, so nothing cached above answers for any of them.
  const recent = addDays(today, -20);
  const oneOffs = Array.from({ length: 7 }, (_, i) => addDays(today, -150 - i * 100));
  const h = await fx.getHistory("GBP", [...oneOffs, recent], ["JPY"], "carol");
  assert.equal(h.status, "partial");
  assert.ok(h.days[recent], "the newest window is one of the six fetched");
  assert.deepEqual(h.missing, oneOffs.slice(-2).sort(), "the two oldest wait for the next request");
  assert.equal(calls.filter((p) => p.includes("..")).length, 6);
});

test("today's rates: a code the source doesn't know is asked about once, not on every request", async () => {
  calls = [];
  await assert.rejects(fx.getLatest("QAA", "erin"), (e: Error & { status?: number }) => e.status === 502);
  await assert.rejects(fx.getLatest("QAA", "erin"), (e: Error & { status?: number }) => e.status === 502);
  await assert.rejects(fx.getLatest("QAA", "frank"), (e: Error & { status?: number }) => e.status === 502);
  assert.deepEqual(calls, ["/v6/latest/QAA"]);
});

test("today's rates: one account can't use up the minute's budget for everyone", async () => {
  calls = [];
  // Twelve codes nobody has asked for yet (each is cached once fetched), all from one account.
  const codes = Array.from({ length: 13 }, (_, i) => `AB${String.fromCharCode(65 + i)}`);
  for (const c of codes.slice(0, 12)) await fx.getLatest(c, "gina");
  assert.equal(calls.length, 12);
  await assert.rejects(fx.getLatest(codes[12], "gina"), (e: Error & { status?: number }) => e.status === 502);
  assert.equal(calls.length, 12, "her thirteenth wasn't sent");
  assert.ok((await fx.getLatest(codes[12], "hank")).rates, "someone else's still is");
  assert.equal(calls.length, 13);
});

test("a redirect from an upstream is refused, never followed, and the reason stays in the log", async () => {
  calls = [];
  const warn = console.warn;
  const logged: string[] = [];
  console.warn = (...args: unknown[]) => { logged.push(args.join(" ")); };
  try {
    await assert.rejects(fx.getLatest("RDR"), (e: Error & { status?: number }) =>
      e.status === 502 && e.message === "Exchange rates are unavailable right now.");
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(calls, ["/v6/latest/RDR"], "the redirect target was never requested");
  assert.equal(logged.length, 1);
  assert.match(logged[0], /^FX: latest rates unreachable \(.+\); not asking again for 5 min\.$/);
});

test("future dates are missing without asking; a dead upstream is 'unavailable', not wrong", async () => {
  const f = await fx.getHistory("ILS", ["2999-01-01"], ["JPY"]);
  assert.deepEqual(f.missing, ["2999-01-01"]);
  down = true;
  const d = await fx.getHistory("ILS", ["2026-01-15"], ["JPY"]);
  assert.equal(d.status, "unavailable");
  assert.deepEqual(d.days, {});
  down = false;
});

test("an FX_*_URL that isn't http(s) turns that source off, logs one error, and falls back to nothing", async () => {
  const saved = { history: process.env.FX_HISTORY_URL, latest: process.env.FX_LATEST_URL, error: console.error, fetch: globalThis.fetch };
  const errors: string[] = [];
  const fetched: string[] = [];
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    fetched.push(String(input));
    return saved.fetch(input, init);
  }) as typeof fetch;
  try {
    process.env.FX_HISTORY_URL = "ftp://rates.example/v1";
    process.env.FX_LATEST_URL = "rates.example/latest";
    // A second copy of the module, so it reads the environment afresh, the way a restart would.
    const spec = "./fx.js?bad-env";
    const off = (await import(spec)) as typeof import("./fx.js");
    assert.equal(errors.length, 2);
    assert.match(errors[0], /FX_HISTORY_URL must be an http:\/\/ or https:\/\/ URL/);
    assert.match(errors[1], /FX_LATEST_URL must be an http:\/\/ or https:\/\/ URL/);

    // JPY as the base: no test above cached a day for it, so this has to go upstream or nowhere.
    const day = addDays(today, -30);
    const h = await off.getHistory("JPY", [day], ["ILS"]);
    assert.equal(h.status, "unavailable");
    assert.deepEqual(h.missing, [day]);
    await assert.rejects(off.getLatest("SEK"), (e: Error & { status?: number }) => e.status === 502);
    assert.deepEqual(fetched, [], "no request to the default hosts, or anywhere else");
    assert.equal(errors.length, 2, "one error each, at startup only");
  } finally {
    process.env.FX_HISTORY_URL = saved.history;
    process.env.FX_LATEST_URL = saved.latest;
    console.error = saved.error;
    globalThis.fetch = saved.fetch;
  }
});
