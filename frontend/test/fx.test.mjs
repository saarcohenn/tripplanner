// Run: cd frontend && npm test
// Which rate an amount gets, and what that makes of a budget (fx.ts), worked out by hand.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

globalThis.window = globalThis;
globalThis.document = { visibilityState: "visible", addEventListener() {} };

const vite = await createServer({
  root: new URL("..", import.meta.url).pathname, configFile: false, appType: "custom", logLevel: "error",
  server: { middlewareMode: true, watch: null, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
});
const { convert, convertTo, fxDate, fxNeeds } = await vite.ssrLoadModule("/src/fx.ts");
after(() => vite.close());

// Units per shekel, on 8 December and today. No day rates are published for Taiwan's dollar.
const THAT_DAY = { ILS: 1, JPY: 46, USD: 0.25 };
const TODAY = { ILS: 1, JPY: 40, USD: 0.3, TWD: 8 };
/** The same rates as somebody with another home currency gets them. */
const per = (rates, home) => Object.fromEntries(Object.entries(rates).map(([c, r]) => [c, r / rates[home]]));
const book = (home) => ({
  home, today: "2026-12-24", asked: new Set(Object.keys(TODAY)), loading: false, ready: true,
  data: {
    base: home, rates: per(TODAY, home), latest: { status: "ok", as_of: null },
    history: { status: "ok", missing: [], days: { "2026-12-08": { rate_date: "2026-12-08", rates: per(THAT_DAY, home) } } },
  },
});
const near = (got, want, why) => assert.ok(typeof got === "number" && Math.abs(got - want) < 1e-6, `${why}: ${got}, not ${want}`);

test("a past day gets its own rate, today and later today's, and a currency without a rate none", () => {
  near(convert(book("ILS"), 4600, "JPY", "2026-12-08").value, 100, "that day");
  for (const day of ["2026-12-24", "2027-03-01", null]) near(convert(book("ILS"), 4000, "JPY", day).value, 100, String(day));
  assert.equal(convert(book("ILS"), 4600, "XXX", "2026-12-08").value, null);
});

test("a booking counts, and asks for rates, on the day it was paid, or on its own day until that's filled in", () => {
  const booking = { date: "2027-03-01", paid_date: "2026-12-08", cost: 1, currency: "JPY" };
  assert.deepEqual([booking, { ...booking, paid_date: null }].map(fxDate), ["2026-12-08", "2027-03-01"]);
  const needs = (budget) => fxNeeds({ trip: { budget, currency: "USD" }, expenses: [], bookings: [booking] }, "ILS", "2026-12-24");
  assert.deepEqual(needs(null), { symbols: ["JPY"], dates: ["2026-12-08"] });
  assert.deepEqual(needs(500).symbols, ["JPY", "USD"], "the budget's currency too");
});

test("everyone sees the same share of a budget, whatever their home currency", () => {
  for (const home of ["ILS", "USD", "JPY"]) {
    near(convertTo(book(home), "JPY", 100, "ILS", "2026-12-08"), 4600, `${home}: at that day's rate`);
    near(convertTo(book(home), "JPY", 4600, "JPY", "2026-12-08"), 4600, `${home}: yen are yen`);
    near(convertTo(book(home), "JPY", 800, "TWD", "2026-12-08"), 4000, `${home}: no day rates for what was spent`);
    near(convertTo(book(home), "TWD", 100, "ILS", "2026-12-08"), 800, `${home}: none for the budget`);
  }
});
