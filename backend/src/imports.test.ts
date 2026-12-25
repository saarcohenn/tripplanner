// Run: cd backend && npm test
// What an import, a hand edit or an AI answer may leave in the database, and what a page is handed
// when an older version left something odd there. Each case below used to take a page down, fail the
// whole import, or lose what was written. The API runs in this process on a fresh temp database, and
// the AI is answered here: nothing goes out.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tripplanner-imports-test-"));
process.env.DATA_DIR = dataDir;

type Db = (typeof import("./db.js"))["db"];
let db: Db;
let base = "";
let cookie = "";
let aiSays = "";
const realFetch = globalThis.fetch;
const server = http.createServer();

async function call(method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await realFetch(`${base}/api${url}`, {
    method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const get = (sql: string, ...args: unknown[]): any => db.prepare(sql).get(...args);
const all = (sql: string, ...args: unknown[]): any[] => db.prepare(sql).all(...args);
/** A pasted block that needs no AI, as the skill writes it. */
const paste = (trip: object) =>
  call("POST", "/import/conversation", { text: "Our trip:\n```json\n" + JSON.stringify({ format: "tripplanner-import/v1", ...trip }) + "\n```" });
async function newTrip(): Promise<number> {
  return (await call("POST", "/trips", { name: "Trip" })).body.id;
}
/** Runs the plan generator to its end with `answer` as the AI's reply. */
async function generate(tripId: number, answer: unknown) {
  aiSays = JSON.stringify(answer);
  await call("POST", `/trips/${tripId}/generate-plan`);
  for (let i = 0; i < 100; i++) {
    const job = (await call("GET", `/trips/${tripId}/plan-job`)).body;
    if (job.status !== "running") return job;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("the job never ended");
}

before(async () => {
  ({ db } = await import("./db.js"));
  const { api } = await import("./routes.js");
  const { authRouter } = await import("./authRoutes.js");
  globalThis.fetch = (async (input: string | URL | Request) => {
    assert.match(String(input), /^https:\/\/openrouter\.ai\//, "only the AI is ever asked");
    return Response.json({ choices: [{ message: { content: aiSays } }], usage: {} });
  }) as typeof fetch;
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter);
  app.use("/api", api);
  server.on("request", app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const res = await realFetch(`${base}/api/auth/setup`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@example.com", password: "password" }),
  });
  cookie = res.headers.getSetCookie()[0].split(";")[0];
  db.prepare("UPDATE users SET llm_provider = 'openrouter', llm_api_key = 'test' WHERE id = 1").run();
});
after(() => {
  globalThis.fetch = realFetch;
  server.closeAllConnections();
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const TOKYO = [35.7, 139.7];
// What was written, and what is kept. A location is both halves or none.
const PAIRS: [unknown, unknown, (number | null)[]][] = [
  [35.7, 139.7, TOKYO], ["35.7", " 139.7 ", TOKYO],
  ["35.7N", "139.7E", [null, null]], ["abc", 139.7, [null, null]], ["", "", [null, null]], [null, 139.7, [null, null]],
  [35.7, undefined, [null, null]], [200, 139.7, [null, null]], [139.7, 35.7, [null, null]], [0, 0, [null, null]],
  [true, false, [null, null]], [{ v: 1 }, [2], [null, null]], [[35.7], [139.7], [null, null]],
  [35.7, 499.7, TOKYO], [35.7, -220.3, TOKYO], // one turn of the globe too far
];
const near = (row: any, [lat, lng]: (number | null)[], why: string) => {
  for (const [got, want] of [[row.lat, lat], [row.lng, lng]]) {
    assert.ok(want === null ? got === null : typeof got === "number" && Math.abs(got - want) < 1e-9, `${why}: ${JSON.stringify([row.lat, row.lng])}`);
  }
};

test("every import keeps a location whole, or keeps none", async () => {
  const tripId = await newTrip();
  for (const [lat, lng, want] of PAIRS) {
    const why = JSON.stringify([lat, lng]);
    const r = await paste({ name: "T", legs: [{ city: "C", lat, lng }], places: [{ name: "P", lat, lng }] });
    assert.equal(r.status, 200, `${why}: ${r.body.error}`);
    near(get("SELECT lat, lng FROM legs ORDER BY id DESC"), want, `pasted city ${why}`);
    near(get("SELECT lat, lng FROM places ORDER BY id DESC"), want, `pasted place ${why}`);
    assert.equal((await call("POST", `/trips/${tripId}/import/apply`, { legs: [{ city: "C", lat, lng }], places: [{ name: "P", lat, lng }] })).status, 200, why);
    near(get("SELECT lat, lng FROM legs ORDER BY id DESC"), want, `imported city ${why}`);
    near(get("SELECT lat, lng FROM places ORDER BY id DESC"), want, `imported place ${why}`);
    assert.equal((await call("POST", `/trips/${tripId}/places/import`, { items: [{ name: "P", lat, lng }] })).status, 200, why);
    near(get("SELECT lat, lng FROM places ORDER BY id DESC"), want, `Maps list ${why}`);
  }
});

test("a location typed or tapped is refused when it isn't one, and the good one stays", async () => {
  const tripId = await newTrip();
  for (const kind of ["places", "legs"]) {
    const { id } = (await call("POST", `/trips/${tripId}/${kind}`, { name: "P", city: "C", lat: 35.7, lng: 139.7 })).body;
    const row = () => get(`SELECT lat, lng FROM ${kind} WHERE id = ?`, id);
    for (const bad of ["35.7N", "abc", true, 200, { v: 1 }, [35.7]]) {
      const r = await call("PUT", `/${kind}/${id}`, { lat: bad, lng: 139.7 });
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.match(r.body.error, /^That location isn't valid/);
      near(row(), TOKYO, `${kind} after ${JSON.stringify(bad)}`);
    }
    // Leaflet counts on past the date line: 183.2 is 176.8 west.
    await call("PUT", `/${kind}/${id}`, { lat: 51.8, lng: 183.2 });
    near(row(), [51.8, -176.8], kind);
    await call("PUT", `/${kind}/${id}`, { lat: null, lng: null });
    near(row(), [null, null], `${kind} cleared`);
  }
});

test("a row an older version stored is read as 'not known', and left as it is", async () => {
  const tripId = await newTrip();
  const leg = (city: string, lat: unknown, lng: unknown) =>
    Number(db.prepare("INSERT INTO legs (trip_id, city, lat, lng) VALUES (?,?,?,?)").run(tripId, city, lat, lng).lastInsertRowid);
  leg("Tokyo", "35.7N", "139.7E");
  const seoul = leg("Seoul", 37.6, 127);
  const place = Number(db.prepare("INSERT INTO places (trip_id, name, lat, lng, duration_min) VALUES (?, 'Palace', 37.58, 126.98, '2 hours')").run(tripId).lastInsertRowid);
  db.prepare("INSERT INTO places (trip_id, name, lat, lng) VALUES (?, 'Temple', '35.7N', 139.7)").run(tripId);
  db.prepare("INSERT INTO bookings (trip_id, title, cost) VALUES (?, 'Hotel', '€120')").run(tripId);
  const trip = (await call("GET", `/trips/${tripId}`)).body;
  assert.deepEqual(trip.legs.map((l: any) => [l.lat, l.lng]), [[null, null], [37.6, 127]]);
  assert.deepEqual(trip.places.map((p: any) => [p.lat, p.lng, p.duration_min]), [[37.58, 126.98, 90], [null, null, 90]]);
  assert.equal(trip.bookings[0].cost, null);
  assert.equal(get("SELECT cost FROM bookings WHERE trip_id = ?", tripId).cost, "€120");
  // The unreadable city used to win every "nearest city", since nothing is further than NaN.
  await call("POST", `/trips/${tripId}/places/assign-legs`, { mode: "auto" });
  assert.equal(get("SELECT leg_id FROM places WHERE id = ?", place).leg_id, seoul);
});

test("one odd value doesn't fail a direct import, and nothing readable is lost", async () => {
  const r = await paste({
    name: { text: "Trip" }, currency: "ILS", budget: "€2000", notes: ["One", "Two"],
    legs: [null, { city: "Rome", arrive_date: "2026-12-01T09:30:00", arrive_time: "9:30", depart_date: "2026-02-31" }, "Paris"],
    places: [{ name: "Forum", city: "Rome", duration_min: "2 hours", category: "Temple", priority: "Must see", notes: { a: 1 } }],
    todos: ["Book flights", null, { text: "Pack", due_date: "soon" }],
    bookings: [{ title: "Hotel", ref: 123456, cost: "€120", notes: "Quiet room" }, { title: "Train", cost: 40, currency: "€" }, { title: "Bus", cost: "12.5", currency: "eur" }],
    plan: { days: [{ date: "2026-12-01", items: [null, { time: "7:30", title: "Walk" }, { time: "7:30 AM", title: "Coffee" }] }, null] },
  });
  assert.equal(r.status, 200, r.body.error);
  const id = r.body.trip_id;
  const pick = (table: string, cols: string) => all(`SELECT ${cols} FROM ${table} WHERE trip_id = ? ORDER BY id`, id).map((row) => Object.values(row));
  assert.deepEqual(Object.values(get("SELECT name, budget, notes FROM trips WHERE id = ?", id)), ["Imported trip", null, "One\nTwo\nBudget: €2000"]);
  assert.deepEqual(pick("legs", "city, arrive_date, arrive_time, depart_date"), [["Rome", "2026-12-01", "09:30", null], ["Paris", null, "", null]]);
  assert.deepEqual(pick("places", "name, duration_min, category, priority, notes"), [["Forum", 90, "sight", "want", ""]]);
  assert.deepEqual(pick("todos", "text, due_date"), [["Book flights", null], ["Pack", null]]);
  assert.deepEqual(pick("bookings", "title, ref, cost, currency, notes"), [
    ["Hotel", "123456", null, "ILS", "Quiet room\nCost: €120"], ["Train", "", null, "ILS", "Cost: 40 €"], ["Bus", "", 12.5, "EUR", ""],
  ]);
  const plan = JSON.parse(get("SELECT plan_json FROM plans WHERE trip_id = ?", id).plan_json);
  assert.deepEqual(plan.days.map((d: any) => d.items.map((it: any) => `${it.time} ${it.title}`)), [["07:30 Walk", "7:30 AM Coffee"]]);
});

test("a price or a budget is never stored in a currency it wasn't written in", async () => {
  const budget = async (t: object) => {
    const { body } = await paste({ name: "Rome", ...t });
    return Object.values(get("SELECT budget, currency, notes FROM trips WHERE id = ?", body.trip_id));
  };
  assert.deepEqual(await budget({ budget: 5000, currency: "€", notes: "Slow days" }), [null, "USD", "Slow days\nBudget: 5000 €"]);
  assert.deepEqual(await budget({ budget: 5000, currency: "yen" }), [null, "USD", "Budget: 5000 yen"]);
  assert.deepEqual(await budget({ budget: 5000, currency: "eur" }), [5000, "EUR", ""]);
  assert.deepEqual(await budget({ budget: 5000, currency: "NIS" }), [5000, "ILS", ""]);
  assert.deepEqual(await budget({ budget: 5000 }), [5000, "USD", ""]);

  // The AI is asked for a booking's own currency, and one without is in the trip's: the one it has now.
  const { importPrompt, mergePrompt } = await import("./prompts.js");
  for (const p of [importPrompt("x"), mergePrompt({ trip: {}, legs: [], places: [], bookings: [] } as any, "x")]) {
    assert.match(p.user.slice(p.user.indexOf('"bookings"')), /"currency"/);
  }
  const id = await newTrip();
  await call("POST", `/trips/${id}/import/apply`, {
    trip: { budget: 3000, currency: "EUR" },
    bookings: [{ title: "Hotel", cost: 400 }, { title: "Bus", cost: 9, currency: "GBP" }],
  });
  assert.deepEqual(
    all("SELECT cost, currency FROM bookings WHERE trip_id = ? ORDER BY id", id).map((b) => Object.values(b)),
    [[400, "EUR"], [9, "GBP"]],
  );

  // A hotel for 400 without a currency of its own, in a text that is in "€" or in another currency than the trip.
  const bookings = [{ title: "Hotel", cost: 400 }];
  const stored = (trip: number) => [
    ...Object.values(get("SELECT budget, currency, notes FROM trips WHERE id = ?", trip)),
    ...Object.values(get("SELECT cost, currency, notes FROM bookings WHERE trip_id = ?", trip)),
  ];
  assert.deepEqual(stored((await paste({ name: "Rome", currency: "€", bookings })).body.trip_id), [null, "USD", "", null, "USD", "Cost: 400 €"]);
  const added = async (trip: object, said: object, chosen = {}) => {
    const to = await newTrip();
    await call("PUT", `/trips/${to}`, trip);
    aiSays = JSON.stringify({ trip: said, bookings });
    const { body } = await call("POST", `/trips/${to}/import/preview`, { text: "The budget and the hotel." });
    await call("POST", `/trips/${to}/import/apply`, { ...body, ...chosen });
    return stored(to);
  };
  assert.deepEqual(await added({ currency: "ILS" }, { budget: 5000, currency: "EUR" }), [null, "ILS", "Budget: 5000 EUR", 400, "EUR", ""]);
  assert.deepEqual(await added({ currency: "ILS" }, { budget: 5000, currency: "ILS" }), [5000, "ILS", "", 400, "ILS", ""]);
  assert.deepEqual(await added({ currency: "ILS" }, { budget: 5000 }), [5000, "ILS", "", 400, "ILS", ""]);
  assert.deepEqual(await added({ currency: "USD" }, { budget: 5000, currency: "EUR" }), [5000, "EUR", "", 400, "EUR", ""]);
  assert.deepEqual(await added({ currency: "USD" }, { budget: 5000, currency: "EUR" }, { trip: {} }), [null, "USD", "", 400, "EUR", ""]); // the trip's blanks unticked
  assert.deepEqual(await added({ currency: "USD", budget: 3000 }, { currency: "EUR" }), [3000, "USD", "", 400, "EUR", ""]);
  assert.deepEqual(await added({ currency: "USD" }, { budget: 900, currency: "€" }), [null, "USD", "Budget: 900 €", null, "USD", "Cost: 400 €"]);
});

test("a to-do added by an import leaves the plan up to date; whatever the planner hears of doesn't", async () => {
  const id = await newTrip();
  const version = () => get("SELECT plan_version FROM trips WHERE id = ?", id).plan_version;
  let v = version();
  await call("POST", `/trips/${id}/import/apply`, { todos: [{ text: "Pack" }] });
  assert.equal(version(), v);
  for (const body of [
    { places: [{ name: "Forum" }] }, { legs: [{ city: "Rome" }] }, { bookings: [{ title: "Hotel" }] },
    { notes: "Slow days" }, { trip: { start_date: "2026-12-01" } },
  ]) {
    await call("POST", `/trips/${id}/import/apply`, body);
    assert.equal(version(), ++v, JSON.stringify(body));
  }
});

test("an imported place only takes a city of its own trip", async () => {
  const other = (await call("POST", `/trips/${await newTrip()}/legs`, { city: "Seoul" })).body.id;
  const tripId = await newTrip();
  const rome = (await call("POST", `/trips/${tripId}/legs`, { city: "Rome" })).body.id;
  const r = await call("POST", `/trips/${tripId}/import/apply`, {
    places: [{ name: "A", leg_id: rome }, { name: "B", leg_id: other, city: "rome" }, { name: "C", existing_leg_id: 999_999 }],
  });
  assert.equal(r.status, 200, r.body.error);
  assert.deepEqual(all("SELECT leg_id FROM places WHERE trip_id = ? ORDER BY id", tripId).map((p) => p.leg_id), [rome, rome, null]);
});

test("an AI answer without days leaves the plan alone and says so", async () => {
  const tripId = await newTrip();
  await call("PUT", `/trips/${tripId}/plan`, { plan: { days: [{ id: "a", date: "2026-12-01", items: [] }] } });
  const before = get("SELECT id, plan_json FROM plans WHERE trip_id = ? ORDER BY id DESC", tripId);
  for (const answer of [{ error: "I could not plan this trip." }, { itinerary: [{ date: "2026-12-01" }] }, [{ date: "2026-12-01" }], { days: [] }, { days: [null] }]) {
    const job = await generate(tripId, answer);
    assert.equal(job.status, "error", JSON.stringify(answer));
    assert.equal(job.error, "The AI's answer had no days in it, so nothing was changed. Try again.");
    assert.deepEqual(get("SELECT id, plan_json FROM plans WHERE trip_id = ? ORDER BY id DESC", tripId), before);
  }
});

test("an odd plan is handed out in the shape the pages read; the app's own comes back byte for byte", async () => {
  const tripId = await newTrip();
  const job = await generate(tripId, {
    days: [null, { date: "Day 1", city: { name: "Rome" }, warnings: "Too long", items: [null, { time: "9:00", title: "Walk", place_id: "7", duration_min: "long" }] }, { date: null, items: "free day", summary: ["Rest.", "Nothing booked."] }],
  });
  assert.equal(job.status, "done", job.error);
  const read = async () => JSON.parse((await call("GET", `/trips/${tripId}`)).body.plan.plan_json);
  const noIds = (doc: any) => ({ ...doc, days: doc.days.map(({ id, ...day }: any) => day) }); // plan.test.ts has those
  const clean = {
    days: [{ date: "Day 1", city: "", warnings: ["Too long"], items: [{ time: "09:00", title: "Walk", place_id: 7, duration_min: 60 }] }, { date: "", items: [], summary: "Rest.\nNothing booked." }],
  };
  assert.deepEqual(noIds(await read()), clean);
  // The same answer, stored as it came by an older version.
  db.prepare("UPDATE plans SET plan_json = ?, advisor_json = ? WHERE trip_id = ?").run(
    JSON.stringify({ days: [null, { date: "2026-12-01", items: null }] }), JSON.stringify({ overall: { a: 1 }, pacing_alerts: "slow down", day_notes: [null] }), tripId
  );
  assert.deepEqual(noIds(await read()), { days: [{ date: "2026-12-01", items: [] }] });
  assert.equal((await call("GET", `/trips/${tripId}`)).body.plan.advisor_json, '{"overall":"","pacing_alerts":[],"day_notes":[]}');
  db.prepare("UPDATE plans SET plan_json = '{\"error\":\"no\"}' WHERE trip_id = ?").run(tripId);
  assert.deepEqual(await read(), { error: "no", days: [] });
  // PlanTab takes the server's plan again when its text changes, so its own save must not change.
  const mine = { days: [{ id: "a", date: "", city: "", wake_time: "", summary: "", items: [{ time: "", kind: "visit", title: "", place_id: null, duration_min: null, pinned: true, booking_id: 3 }], warnings: [] }], unscheduled_place_ids: [4], notes: " x " };
  const sent = JSON.stringify(mine);
  assert.equal((await call("PUT", `/trips/${tripId}/plan`, { plan: mine })).body.plan_json, sent);
  assert.equal((await call("GET", `/trips/${tripId}`)).body.plan.plan_json, sent);
});
