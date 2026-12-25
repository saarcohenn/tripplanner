// Run: cd backend && npm test
// The real create routes over HTTP, with a real session and a fresh database in a temp dir. No
// network: the AI provider's address is answered here.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tripplanner-once-test-"));
process.env.DATA_DIR = dataDir;

// The AI: answers after `ai.ms` with `ai.text`, or fails. `ai.calls` counts what it would cost.
const ai = { ms: 0, fail: false, calls: 0, text: "" };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input: any, init?: any) => {
  const url = String(input?.url ?? input);
  if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
  ai.calls++;
  await new Promise((r) => setTimeout(r, ai.ms));
  if (ai.fail) return new Response("overloaded", { status: 500 });
  return Response.json({ content: [{ type: "text", text: ai.text }], usage: {}, choices: [{ message: { content: ai.text } }] });
};

let db: typeof import("./db.js")["db"];
let once: typeof import("./once.js")["once"];
let base = "";
let server: http.Server;
let first = "", second = ""; // two people's sessions
let trip = 0;
let extra: (app: express.Express) => void = () => {};

before(async () => {
  ({ db } = await import("./db.js"));
  ({ once } = await import("./once.js"));
  const { api } = await import("./routes.js");
  const { createSession } = await import("./auth.js");
  const { ensurePersonalRoom } = await import("./rooms.js");
  const person = (email: string) => {
    const id = Number(db.prepare("INSERT INTO users (email, password_hash, status, llm_provider, llm_api_key, llm_model) VALUES (?, 'x', 'approved', 'anthropic', 'k', 'm')").run(email).lastInsertRowid);
    ensurePersonalRoom(id, "", email);
    return `sid=${createSession(id)}`;
  };
  first = person("first@example.com");
  second = person("second@example.com");
  // The second one shares the first one's trips.
  db.prepare("INSERT INTO room_members (room_id, user_id, role) VALUES (1, 2, 'editor')").run();
  const app = express();
  app.use(express.json());
  // Made-up handlers for what no real route does on purpose (see the last tests).
  app.use("/made-up", (req: any, _res, next) => { req.user = { id: 1 }; next(); });
  extra(app);
  app.use("/api", api);
  server = app.listen(0);
  await new Promise((r) => server.on("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  globalThis.fetch = realFetch;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const post = async (url: string, body: unknown, key?: string, cookie = first, signal?: AbortSignal) => {
  const r = await fetch(base + url, {
    method: "POST", signal,
    headers: { "content-type": "application/json", cookie, ...(key ? { "Idempotency-Key": key } : {}) },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() as any, replayed: r.headers.get("idempotency-replayed") };
};
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
const rows = () => Object.fromEntries(
  ["rooms", "room_members", "notifications", "trips", "legs", "places", "todos", "expenses", "bookings", "plans", "plan_chat"].map((t) => [t, count(t)]),
);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  Object.assign(ai, { ms: 0, fail: false, calls: 0, text: "{}" });
  trip = (await post("/api/trips", { name: "Trip" })).body.id;
});

const day = { days: [{ id: "d1", date: "2026-12-01", city: "Rome", items: [] }] };
const exported = "```json\n" + JSON.stringify({
  format: "tripplanner-import/v1", name: "Exported", legs: [{ city: "Oslo" }], places: [{ name: "Opera", city: "Oslo" }], todos: [], bookings: [],
}) + "\n```";
const pasted = "We are going to Rome for four days in March, and we want to see the Trevi fountain.";

/** Every route that adds something: what is sent, and what one save adds. */
const creates: [name: string, url: () => string, body: unknown, adds: Record<string, number>][] = [
  ["a trip", () => "/api/trips", { name: "Another" }, { trips: 1 }],
  ["a room", () => "/api/rooms", { name: "Family" }, { rooms: 1, room_members: 1 }],
  ["a leg", () => `/api/trips/${trip}/legs`, { city: "Rome" }, { legs: 1 }],
  ["a place", () => `/api/trips/${trip}/places`, { name: "Trevi" }, { places: 1 }],
  ["a todo", () => `/api/trips/${trip}/todos`, { text: "Pack" }, { todos: 1 }],
  ["an expense", () => `/api/trips/${trip}/expenses`, { title: "Lunch", amount: 12 }, { expenses: 1 }],
  ["a booking", () => `/api/trips/${trip}/bookings`, { title: "Hotel" }, { bookings: 1 }],
  ["an exported trip", () => "/api/import/conversation", { text: exported }, { trips: 1, legs: 1, places: 1 }],
  ["a pasted trip", () => "/api/import/conversation", { text: pasted }, { trips: 1, legs: 1 }],
  ["items for a trip", () => `/api/trips/${trip}/import/apply`, { notes: "Hello", legs: [{ city: "Pisa" }], places: [{ name: "Tower" }], todos: [{ text: "Book" }], bookings: [{ title: "Train" }] }, { legs: 1, places: 1, todos: 1, bookings: 1 }],
  ["a list of places", () => `/api/trips/${trip}/places/import`, { items: [{ name: "A" }, { name: "B" }] }, { places: 2 }],
  ["a chat message", () => `/api/trips/${trip}/plan/chat`, { day_id: "d1", message: "Lighter, please" }, { plan_chat: 2 }],
];
for (const [name, url, body, adds] of creates) {
  test(`${name}, sent twice with one key: added once, answered the same`, async () => {
    ai.text = JSON.stringify({ name: "Rome", legs: [{ city: "Rome" }], reply: "Done." });
    db.prepare("INSERT INTO plans (trip_id, plan_version, plan_json) VALUES (?, 0, ?)").run(trip, JSON.stringify(day));
    const start = rows();
    const key = crypto.randomUUID();
    const a = await post(url(), body, key);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.replayed, null);
    const b = await post(url(), body, key);
    assert.deepEqual([b.status, b.body, b.replayed], [200, a.body, "true"]);
    const now = rows();
    const added = Object.fromEntries(Object.keys(now).filter((t) => now[t] !== start[t]).map((t) => [t, now[t] - start[t]]));
    assert.deepEqual(added, adds);
    assert.ok(ai.calls <= 1, "the AI was asked at most once");
  });
}

test("a chat message sent again is answered with the day the AI read, whatever has become of it since", async () => {
  ai.text = JSON.stringify({ reply: "Done." });
  const store = (plan: object) => db.prepare("INSERT INTO plans (trip_id, plan_version, plan_json) VALUES (?, 0, ?)").run(trip, JSON.stringify(plan));
  const ask = async () => (await post(`/api/trips/${trip}/plan/chat`, { day_id: "d1", message: "Lighter, please" }, key)).body.day;
  const key = crypto.randomUUID();
  store(day);
  assert.deepEqual(await ask(), day.days[0]);
  store({ days: [{ ...day.days[0], items: [{ time: "19:00", kind: "meal", title: "Dinner" }] }] });
  assert.deepEqual(await ask(), day.days[0]); // so the app knows that the dinner isn't in what's on offer
});

test("an invite sent twice: joined and told once, and no \"already a member\"", async () => {
  const room = (await post("/api/rooms", { name: "Friends" })).body.id;
  const told = count("notifications");
  const key = crypto.randomUUID();
  await post(`/api/rooms/${room}/invite`, { identifier: "second@example.com", role: "editor" }, key);
  const again = await post(`/api/rooms/${room}/invite`, { identifier: "second@example.com", role: "editor" }, key);
  assert.deepEqual([again.status, again.replayed, again.body.ok], [200, "true", true]);
  assert.equal(count("notifications"), told + 1);
  // Taken out of the room since: invited again, they join again.
  db.prepare("DELETE FROM room_members WHERE room_id = ? AND user_id = 2").run(room);
  assert.equal((await post(`/api/rooms/${room}/invite`, { identifier: "second@example.com", role: "editor" }, key)).replayed, null);
  assert.ok(db.prepare("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = 2").get(room));
});

test("no key (an app cached from before): two saves are two", async () => {
  await post(`/api/trips/${trip}/todos`, { text: "Water" });
  await post(`/api/trips/${trip}/todos`, { text: "Water" });
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM todos WHERE trip_id = ?").get(trip) as any).c, 2);
});

test("the same thing on purpose: a new key adds it again", async () => {
  await post(`/api/trips/${trip}/expenses`, { title: "Coffee", amount: 4 }, crypto.randomUUID());
  await post(`/api/trips/${trip}/expenses`, { title: "Coffee", amount: 4 }, crypto.randomUUID());
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM expenses WHERE trip_id = ?").get(trip) as any).c, 2);
});

test("a key belongs to one person", async () => {
  const key = crypto.randomUUID();
  const a = await post(`/api/trips/${trip}/todos`, { text: "Tickets" }, key, first);
  const b = await post(`/api/trips/${trip}/todos`, { text: "Tickets" }, key, second);
  assert.equal(b.replayed, null);
  assert.notEqual(a.body.id, b.body.id);
  // While the first one's is still being worked on, too.
  Object.assign(ai, { ms: 50, text: JSON.stringify({ name: "Rome" }) });
  const other = crypto.randomUUID();
  const [c, d] = await Promise.all([first, second].map((who) => post("/api/import/conversation", { text: pasted }, other, who)));
  assert.deepEqual([c.status, d.status, d.replayed], [200, 200, null]);
  assert.notEqual(c.body.trip_id, d.body.trip_id);
});

test("a key belongs to one request: anything else sent with it is refused, not swallowed", async () => {
  const key = crypto.randomUUID();
  await post(`/api/trips/${trip}/todos`, { text: "One" }, key);
  const other = await post(`/api/trips/${trip}/todos`, { text: "Two" }, key);
  assert.equal(other.status, 422);
  const elsewhere = await post(`/api/trips/${trip}/expenses`, { text: "One" }, key);
  assert.equal(elsewhere.status, 422);
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM todos WHERE trip_id = ?").get(trip) as any).c, 1);
});

test("a refused save isn't remembered: the same one works once the reason is gone", async () => {
  const room = (await post("/api/rooms", { name: "Late" })).body.id;
  const key = crypto.randomUUID();
  const invite = { identifier: "third@example.com", role: "viewer" };
  assert.equal((await post(`/api/rooms/${room}/invite`, invite, key)).status, 404);
  db.prepare("INSERT INTO users (email, password_hash, status) VALUES ('third@example.com', 'x', 'approved')").run();
  assert.equal((await post(`/api/rooms/${room}/invite`, invite, key)).status, 200);
});

test("sent again while the AI is still at it: one import, both answered", async () => {
  ai.ms = 150;
  ai.text = JSON.stringify({ name: "Rome", legs: [{ city: "Rome" }] });
  const start = count("trips");
  const key = crypto.randomUUID();
  const one = post("/api/import/conversation", { text: pasted }, key);
  await wait(50);
  const [a, b] = await Promise.all([one, post("/api/import/conversation", { text: pasted }, key)]);
  assert.deepEqual([a.body, b.replayed], [b.body, "true"]);
  assert.equal(count("trips") - start, 1);
  assert.equal(ai.calls, 1);
});

test("the AI fails: both waiting requests say so, nothing is kept, and trying again works", async () => {
  Object.assign(ai, { ms: 100, fail: true });
  const start = count("trips");
  const key = crypto.randomUUID();
  const [a, b] = await Promise.all([1, 2].map(() => post("/api/import/conversation", { text: pasted }, key)));
  assert.ok(a.status >= 500 && b.status === a.status && a.body.error === b.body.error, JSON.stringify([a, b]));
  assert.equal(ai.calls, 1);
  Object.assign(ai, { ms: 0, fail: false, text: JSON.stringify({ name: "Rome" }) });
  assert.equal((await post("/api/import/conversation", { text: pasted }, key)).status, 200);
  assert.equal(count("trips") - start, 1);
});

test("the phone hangs up while the AI works: the import is finished, and the next try gets it", async () => {
  Object.assign(ai, { ms: 100, text: JSON.stringify({ name: "Rome" }) });
  const start = count("trips");
  const key = crypto.randomUUID();
  await assert.rejects(post("/api/import/conversation", { text: pasted }, key, first, AbortSignal.timeout(30)));
  await wait(250);
  assert.equal(count("trips") - start, 1);
  const again = await post("/api/import/conversation", { text: pasted }, key);
  assert.deepEqual([again.status, again.replayed, count("trips") - start], [200, "true", 1]);
});

test("a new city goes last, and an older app's own order still counts", async () => {
  await post(`/api/trips/${trip}/import/apply`, { legs: [{ city: "A" }, { city: "B" }, { city: "C" }] });
  const order = async () => {
    const r = await realFetch(`${base}/api/trips/${trip}`, { headers: { cookie: first } });
    return ((await r.json()) as any).legs.map((l: any) => l.city).join("");
  };
  await post(`/api/trips/${trip}/legs`, { city: "D" }, crypto.randomUUID());
  assert.equal(await order(), "ABCD");
  db.prepare("DELETE FROM legs WHERE trip_id = ? AND city IN ('A', 'B')").run(trip);
  await post(`/api/trips/${trip}/legs`, { city: "E" }, crypto.randomUUID());
  assert.equal(await order(), "CDE");
  await post(`/api/trips/${trip}/legs`, { city: "F", seq: 0 });
  assert.equal(await order(), "FCDE");
});

// What no real route does on purpose: write, then fail; answer an error without throwing it.
let half = { throws: true };
let full = { yes: true };
extra = (app) => {
  const wrap = (fn: any) => async (req: any, res: any) => {
    try { await fn(req, res); } catch (e: any) { res.status(e.status || 500).json({ error: e.message }); }
  };
  app.post("/made-up/full", (req, res, next) => wrap(once((_req, r) => {
    if (full.yes) return void r.status(409).json({ error: "No room left" });
    r.json({ ok: true });
  }))(req, res));
  app.post("/made-up/half", (req, res, next) => wrap(once((_req, r) => {
    db.prepare("INSERT INTO notifications (user_id, message) VALUES (1, 'half')").run();
    db.transaction(() => { db.prepare("INSERT INTO notifications (user_id, message) VALUES (1, 'half, nested')").run(); })();
    if (half.throws) throw new Error("the disk is full");
    r.status(201).json({ ok: true });
  }))(req, res));
};
test("a save that fails half-way leaves nothing behind, nested transactions included", async () => {
  const start = count("notifications");
  const key = crypto.randomUUID();
  const failed = await post("/made-up/half", {}, key);
  assert.deepEqual([failed.status, failed.body.error, count("notifications") - start], [500, "the disk is full", 0]);
  half.throws = false;
  assert.equal((await post("/made-up/half", {}, key)).status, 201);
  const again = await post("/made-up/half", {}, key);
  assert.deepEqual([again.status, again.replayed, count("notifications") - start], [201, "true", 2]);
});

test("an answer that says no isn't kept either", async () => {
  const key = crypto.randomUUID();
  const no = await post("/made-up/full", {}, key);
  assert.deepEqual([no.status, no.body.error], [409, "No room left"]);
  full.yes = false;
  const yes = await post("/made-up/full", {}, key);
  assert.deepEqual([yes.status, yes.replayed], [200, null]);
});

test("deleted since, by somebody else: the same thing again is a new one, not \"already there\"", async () => {
  const again = async (url: string, body: unknown, table: string, id: (added: any) => number) => {
    const key = crypto.randomUUID();
    const was = id((await post(url, body, key)).body);
    db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(was);
    const [a, b] = await Promise.all([post(url, body, key), post(url, body, key)]);
    assert.ok(id(a.body) > was && db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id(a.body)), url);
    assert.deepEqual([a.replayed, b.replayed, b.body], [null, "true", a.body], "and still only once");
  };
  await again(`/api/trips/${trip}/expenses`, { title: "Coffee", amount: 4 }, "expenses", (e) => e.id);
  await again("/api/trips", { name: "Rome" }, "trips", (t) => t.id);
  await again("/api/import/conversation", { text: exported }, "trips", (r) => r.trip_id);
});

test("several things added at once, and deleted since: a new save once the last of them is gone", async () => {
  for (const [url, body] of [
    [`/api/trips/${trip}/import/apply`, { legs: [{ city: "Pisa" }], places: [{ name: "Tower" }], todos: [{ text: "Book" }], bookings: [{ title: "Train" }] }],
    [`/api/trips/${trip}/places/import`, { items: [{ name: "A" }, { name: "B" }] }],
  ] as const) {
    const key = crypto.randomUUID();
    const added: [table: string, id: number][] = (await post(url, body, key)).body.rows;
    assert.ok(added.length >= 2);
    for (const [i, [table, id]] of added.entries()) {
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
      assert.equal((await post(url, body, key)).replayed, i === added.length - 1 ? null : "true", `${url}: ${i + 1} gone`);
    }
  }
});

test("answers are kept for a day", async () => {
  const key = crypto.randomUUID();
  await post(`/api/trips/${trip}/todos`, { text: "Old" }, key);
  db.prepare("UPDATE idempotency_keys SET created_at = datetime('now', '-25 hours') WHERE key = ?").run(key);
  await post(`/api/trips/${trip}/todos`, { text: "New" }, crypto.randomUUID());
  assert.equal(db.prepare("SELECT 1 FROM idempotency_keys WHERE key = ?").get(key), undefined);
});
