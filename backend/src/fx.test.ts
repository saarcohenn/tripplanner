// Run: cd backend && npm test   (type-checks with tsconfig.test.json, then runs every src/**/*.test.ts)
// No network: a throwaway HTTP server stands in for Frankfurter and open.er-api, and FX_*_URL point
// at it before fx.ts is imported (it reads them once, at load). The database goes to a fresh temp
// dir whatever DATA_DIR says, so a test run never writes into real data.
//
// Order matters below: fx.ts keeps its cooldowns and per-minute budgets in memory, so the tests
// that park an upstream run last.
import { test, before, after, mock } from "node:test";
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
// Codes on today's source's list whose own address always fails, each in its own way.
const FAILING: Record<string, (res: http.ServerResponse) => void> = {
  // Moved: if this were followed, the request would succeed against /v6/latest/ILS.
  RDR: (res) => { res.writeHead(302, { location: "/v6/latest/ILS" }).end(); },
  // Rate-limited, without a Retry-After to say for how long.
  TMR: (res) => { res.writeHead(429).end("{}"); },
  // Slow, then a 503, which on its own parks the source for a minute.
  SLW: (res) => { setTimeout(() => res.writeHead(503).end("{}"), 100); },
  // Saying how long to wait: in seconds, as a date, far too long, and for under a minute.
  MNT: (res) => { res.writeHead(503, { "retry-after": "120" }).end("{}"); },
  MND: (res) => { res.writeHead(429, { "retry-after": new Date(Date.now() + 180_000).toUTCString() }).end("{}"); },
  MNC: (res) => { res.writeHead(503, { "retry-after": "86400" }).end("{}"); },
  MNS: (res) => { res.writeHead(503, { "retry-after": "30" }).end("{}"); },
  // A Retry-After that doesn't count: no time at all, and on a status that isn't a 429 or 503.
  MNZ: (res) => { res.writeHead(429, { "retry-after": "0" }).end("{}"); },
  MNF: (res) => { res.writeHead(500, { "retry-after": "120" }).end("{}"); },
};
// The codes today's source has rates for. Like open.er-api, every answer lists all of them, its base
// included, and any other code is one it doesn't know. The AB* codes are made up for the budget test.
const LATEST_CODES = [...BASES, "CHF", ...Object.keys(FAILING), ...Array.from({ length: 13 }, (_, i) => `AB${String.fromCharCode(65 + i)}`)];

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://x");
  calls.push(url.pathname);
  if (down) { res.writeHead(503).end("{}"); return; }
  if (url.pathname === "/v1/currencies") { res.end(JSON.stringify(Object.fromEntries(BASES.map((b) => [b, b])))); return; }
  if (url.pathname.startsWith("/v6/latest/")) {
    const code = url.pathname.slice("/v6/latest/".length);
    if (Object.hasOwn(FAILING, code)) { FAILING[code](res); return; }
    if (!LATEST_CODES.includes(code)) {
      // A code it doesn't know: a 404, the way open.er-api answers; for QB* codes, the same body with a 200.
      const body = '{"result":"error","error-type":"unsupported-code"}';
      if (code.startsWith("QB")) res.end(body);
      else res.writeHead(404).end(body);
      return;
    }
    const rates = Object.fromEntries(LATEST_CODES.map((c) => [c, c === code ? 1 : c === "JPY" ? 41.6 : 2]));
    res.end(JSON.stringify({ result: "success", time_last_update_unix: 1765238400, rates }));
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
  // The source's currency list, as the tests above leave it, so fetching it doesn't take one of
  // Alice's twelve when this test runs alone.
  const { setSetting } = await import("./db.js");
  setSetting("fx_history_currencies", JSON.stringify({ ts: Date.now(), codes: BASES }));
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
  // Nothing above asked for today's rates, so no answer lists the source's codes yet: each is tried.
  calls = [];
  const refused = (e: Error & { status?: number }) => e.status === 502;
  await assert.rejects(fx.getLatest("QAA", "erin"), refused);
  await assert.rejects(fx.getLatest("QAA", "erin"), refused);
  await assert.rejects(fx.getLatest("QAA", "frank"), refused);
  // Said in the body of a 200 instead of with a 404: just as unknown.
  await assert.rejects(fx.getLatest("QBB", "erin"), refused);
  await assert.rejects(fx.getLatest("QBB", "frank"), refused);
  assert.deepEqual(calls, ["/v6/latest/QAA", "/v6/latest/QBB"]);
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

test("today's rates: once an answer lists the source's codes, any other is refused without asking", async () => {
  // An answer as the source gives it, listing every code it has. (The budget test above kept a
  // dozen like it; this one is here so the test doesn't lean on that.)
  const { setSetting } = await import("./db.js");
  setSetting("fx_EUR", JSON.stringify({ ts: Date.now(), rates: Object.fromEntries(LATEST_CODES.map((c) => [c, 1])), as_of: null }));
  calls = [];
  // From any account, as fast as it likes: none of these goes upstream or spends a budget.
  for (const [code, user] of [["ZZA", "ivan"], ["ZZB", "ivan"], ["QCC", "judy"]]) {
    await assert.rejects(fx.getLatest(code, user), (e: Error & { status?: number }) => e.status === 502);
  }
  assert.deepEqual(calls, []);
  // A code on the list that nobody has asked about yet still goes out.
  assert.ok((await fx.getLatest("CHF", "ivan")).rates);
  assert.deepEqual(calls, ["/v6/latest/CHF"]);
});

test("today's rates: a code whose own answer is kept is asked again when it's old, listed or not", async () => {
  // A source that leaves the base out of its own answer: no answer lists CHE, but the source has
  // answered for it before, so once that answer is past its 12 hours it's asked for again.
  const { setSetting } = await import("./db.js");
  setSetting("fx_CHE", JSON.stringify({ ts: Date.now() - 13 * 3600_000, rates: { ILS: 3.9 }, as_of: null }));
  calls = [];
  await fx.getLatest("CHE", "kim").catch(() => {}); // the stand-in doesn't know it any more: a 404
  assert.deepEqual(calls, ["/v6/latest/CHE"], "asked, not refused");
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
  assert.match(logged[0], /^FX: latest rates unreachable \(.+\); not asking again for 1 min\.$/);
});

test("future dates are missing without asking; a dead upstream is 'unavailable', not wrong, and asked again a minute on", async () => {
  const f = await fx.getHistory("ILS", ["2999-01-01"], ["JPY"]);
  assert.deepEqual(f.missing, ["2999-01-01"]);
  down = true;
  const d = await fx.getHistory("ILS", ["2026-01-15"], ["JPY"]);
  assert.equal(d.status, "unavailable");
  assert.deepEqual(d.days, {});
  down = false;
  // Back, but parked for a minute after the failure: still 'unavailable', without asking.
  calls = [];
  assert.equal((await fx.getHistory("ILS", ["2026-01-15"], ["JPY"])).status, "unavailable");
  assert.equal(calls.length, 0);
  // A minute on it's asked again. A page whose answer had rates missing asks again every minute
  // it's open, so with the old 5 min here, day rates stayed off for over 5 min after the source
  // was back.
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  try {
    const back = await fx.getHistory("ILS", ["2026-01-15"], ["JPY"]);
    assert.equal(back.status, "ok");
    assert.equal(back.days["2026-01-15"]?.rates.JPY, 40);
    assert.equal(calls.filter((p) => p.includes("..")).length, 1);
  } finally {
    mock.timers.reset();
  }
});

test("a 429 that doesn't say for how long parks that upstream for 5 min, and a failure beside it can't cut that short", async () => {
  const warn = console.warn;
  const logged: string[] = [];
  console.warn = (...args: unknown[]) => { logged.push(args.join(" ")); };
  const refused = (e: Error & { status?: number }) => e.status === 502;
  // A minute on, past the pause the redirect test left on today's rates.
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  try {
    calls = [];
    // SLW is already out when TMR's 429 comes back, and fails a moment later with a 503, which on
    // its own parks the source for a minute.
    await Promise.all([assert.rejects(fx.getLatest("TMR"), refused), assert.rejects(fx.getLatest("SLW"), refused)]);
    assert.deepEqual([...calls].sort(), ["/v6/latest/SLW", "/v6/latest/TMR"]);
    assert.deepEqual(logged, ["FX: latest rates failed (429); not asking again for 5 min."]);
    mock.timers.tick(4 * 60_000);
    await assert.rejects(fx.getLatest("TMR"), refused);
    assert.equal(calls.length, 2, "not asked again 4 min on");
  } finally {
    console.warn = warn;
    mock.timers.reset();
  }
});

test("a Retry-After on a 429 or 503 is kept to, in seconds or as a date, for up to an hour; others get the usual pause", async () => {
  const warn = console.warn;
  const logged: string[] = [];
  console.warn = (...args: unknown[]) => { logged.push(args.join(" ")); };
  const refused = (e: Error & { status?: number }) => e.status === 502;
  // Ten minutes on, past every pause the tests above left, and on a whole second: a Retry-After
  // date has whole seconds, so it's then exactly as far off as it says.
  mock.timers.enable({ apis: ["Date"], now: Math.ceil(Date.now() / 1000) * 1000 + 10 * 60_000 });
  try {
    const cases = [
      ["MNT", 503, 120, "2 min"], ["MND", 429, 180, "3 min"], ["MNC", 503, 3600, "60 min"], ["MNS", 503, 30, "30 s"],
      // A 429's own 5 min, and any failure's minute.
      ["MNZ", 429, 300, "5 min"], ["MNF", 500, 60, "1 min"],
    ] as const;
    for (const [code, status, seconds, said] of cases) {
      calls = [];
      logged.length = 0;
      await assert.rejects(fx.getLatest(code), refused);
      assert.deepEqual(logged, [`FX: latest rates failed (${status}); not asking again for ${said}.`]);
      mock.timers.tick(seconds * 1000 - 1000);
      await assert.rejects(fx.getLatest(code), refused);
      assert.equal(calls.length, 1, `${code}: left alone until a second before ${said}`);
      mock.timers.tick(1000);
      await assert.rejects(fx.getLatest(code), refused);
      assert.equal(calls.length, 2, `${code}: asked again at ${said}`);
      mock.timers.tick(61 * 60_000); // past the pause that second answer set
    }
  } finally {
    console.warn = warn;
    mock.timers.reset();
  }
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
    // USD: on the source's list and with no answer of its own kept, so nothing but the URL check
    // stands between it and an upstream request.
    const { getSetting } = await import("./db.js");
    assert.equal(getSetting("fx_USD"), null);
    await assert.rejects(off.getLatest("USD"), (e: Error & { status?: number }) => e.status === 502);
    assert.deepEqual(fetched, [], "no request to the default hosts, or anywhere else");
    assert.equal(errors.length, 2, "one error each, at startup only");
  } finally {
    process.env.FX_HISTORY_URL = saved.history;
    process.env.FX_LATEST_URL = saved.latest;
    console.error = saved.error;
    globalThis.fetch = saved.fetch;
  }
});

test("today's rates: with their source down, the last ones kept stand in for up to a week", async () => {
  const { setSetting } = await import("./db.js");
  const keep = (hours: number) =>
    setSetting("fx_CHF", JSON.stringify({ ts: Date.now() - hours * 3600_000, rates: { ILS: 3.9 }, as_of: "2026-12-01T00:00:00.000Z" }));
  // Two days on, so no pause from the tests above is left.
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 48 * 3600_000 });
  mock.method(console, "warn", () => {}); // it says once that the source is down
  down = true;
  try {
    keep(13);
    const old = await fx.getLatest("CHF", "lena");
    assert.deepEqual([old.rates.ILS, old.as_of], [3.9, "2026-12-01T00:00:00.000Z"]);
    keep(8 * 24);
    await assert.rejects(fx.getLatest("CHF", "lena"), (e: Error & { status?: number }) => e.status === 502);
    // The source saying once that it doesn't know a code it has had rates for changes nothing.
    down = false;
    mock.timers.tick(61_000);
    LATEST_CODES.splice(LATEST_CODES.indexOf("CHF"), 1);
    keep(13);
    assert.equal((await fx.getLatest("CHF", "lena")).rates.ILS, 3.9);
    assert.equal((await fx.getLatest("CHF", "lena")).rates.ILS, 3.9, "nor within the hour after");
    LATEST_CODES.push("CHF");
    down = true;
    mock.timers.tick(2 * 3600_000);
    keep(13);
    assert.equal((await fx.getLatest("CHF", "lena")).rates.ILS, 3.9, "nor at the next outage");
    // Back, and past the minute's pause: asked again, not served from the old answer.
    down = false;
    keep(13);
    mock.timers.tick(61_000);
    assert.equal((await fx.getLatest("CHF", "lena")).rates.JPY, 41.6);
  } finally {
    down = false;
    mock.timers.reset();
    mock.restoreAll();
  }
});
