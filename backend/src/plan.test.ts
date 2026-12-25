// Run: cd backend && npm test
// The plan's rules, and what two people may do to a trip at once, over HTTP: the real routers on a port
// of their own. The database goes to a fresh temp dir whatever DATA_DIR says, and nothing leaves the
// machine: the AI is answered below.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import { isPlan, withDayIds } from "./planDoc.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tripplanner-plan-test-"));
process.env.DATA_DIR = dataDir;

/** What the AI answers next, and what it was asked last. */
let ai = "{}";
let asked = "";
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init: any) => {
  if (String(url).startsWith("http://127.0.0.1")) return realFetch(url, init);
  if (!String(url).startsWith("https://api.anthropic.com/")) throw new Error(`no network in tests: ${url}`);
  asked = init.body;
  return new Response(JSON.stringify({ content: [{ type: "text", text: ai }], usage: {} }));
}) as typeof fetch;

let base = "";
let cookie = "";
let db: typeof import("./db.js").db;
let server: http.Server;

async function call(method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/api${url}`, {
    method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

/** Everything a trip's event stream says, as [event, data], until stop() is called. */
async function listen(tripId: number) {
  const heard: [string, any][] = [];
  const ctl = new AbortController();
  const res = await fetch(`${base}/api/trips/${tripId}/events`, { headers: { cookie }, signal: ctl.signal });
  void (async () => {
    let buf = "";
    try {
      for await (const chunk of res.body as any) {
        buf += new TextDecoder().decode(chunk);
        for (let end; (end = buf.indexOf("\n\n")) >= 0; buf = buf.slice(end + 2)) {
          const m = /^event: (\w+)\ndata: (.*)/.exec(buf.slice(0, end));
          if (m) heard.push([m[1], JSON.parse(m[2])]);
        }
      }
    } catch { /* stopped */ }
  })();
  return { heard, stop: () => ctl.abort() };
}

async function until<T>(what: () => T | undefined | false): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const v = what();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waited 5 s for nothing");
}

const plan = (...summaries: string[]) => ({
  days: summaries.map((summary, i) => ({
    id: `d${i + 1}`, date: `2026-12-0${i + 1}`, city: "Tokyo", wake_time: "08:00", summary, items: [],
  })),
});
const stored = (tripId: number): any => db.prepare("SELECT * FROM plans WHERE trip_id = ? ORDER BY id DESC LIMIT 1").get(tripId);
const newTrip = async (): Promise<number> =>
  (await call("POST", "/trips", { name: "t", start_date: "2026-12-01", end_date: "2026-12-02" })).body.id;

before(async () => {
  ({ db } = await import("./db.js"));
  const { api } = await import("./routes.js");
  const { authRouter } = await import("./authRoutes.js");
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter);
  app.use("/api", api);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const res = await fetch(`${base}/api/auth/setup`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@example.com", password: "12345678" }),
  });
  cookie = res.headers.get("set-cookie")!.split(";")[0];
  db.prepare("UPDATE users SET llm_provider = 'anthropic', llm_api_key = 'test'").run();
});
after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("a save made on an older version writes nothing and gets the newer one back", async () => {
  const id = await newTrip();
  const first = await call("PUT", `/trips/${id}/plan`, { plan: plan("one", "two"), base: null });
  assert.deepEqual([first.status, first.body.revision, first.body.mode], [200, 1, "manual"]);
  const start = { id: first.body.id, revision: 1 };
  const mine = await call("PUT", `/trips/${id}/plan`, { plan: plan("mine", "two"), base: start });
  assert.deepEqual([mine.status, mine.body.id, mine.body.revision], [200, start.id, 2]);
  const theirs = await call("PUT", `/trips/${id}/plan`, { plan: plan("one", "theirs"), base: start });
  assert.deepEqual([theirs.status, theirs.body.plan.revision, JSON.parse(theirs.body.plan.plan_json).days[0].summary], [409, 2, "mine"]);
  assert.equal(JSON.parse(stored(id).plan_json).days[1].summary, "two");
  assert.equal((await call("PUT", `/trips/${id}/plan`, { plan: plan("x"), base: null })).status, 409, "somebody else made the first plan");
});

test("the plan knows its last saves by name, so an app whose save got no answer can tell whether it got there", async () => {
  const id = await newTrip();
  const put = (save: unknown, revision: number | null) =>
    call("PUT", `/trips/${id}/plan`, { plan: plan("x"), base: revision && { id: stored(id).id, revision }, save });
  assert.equal((await put("first", null)).body.saves, "first");
  assert.equal((await put("second", 1)).body.saves, "first second");
  const refused = await put("late", 1);
  assert.deepEqual([refused.status, refused.body.plan.saves], [409, "first second"]);
  assert.equal((await call("GET", `/trips/${id}`)).body.plan.saves, "first second");
  for (const odd of [undefined, "", "two words", 7, { a: 1 }, "x".repeat(41)]) {
    assert.equal((await call("PUT", `/trips/${id}/plan`, { plan: plan("x"), save: odd })).body.saves, "first second");
  }
  for (let i = 0; i < 120; i++) await call("PUT", `/trips/${id}/plan`, { plan: plan("x"), save: `n${i}` });
  const names = stored(id).saves.split(" ");
  assert.deepEqual([names.length, names[0], names[99]], [100, "n20", "n119"]);
});

test("of each app the plan keeps only the last save's name, so a hundred by somebody else don't push one out", async () => {
  const id = await newTrip();
  const put = async (save: string) => (await call("PUT", `/trips/${id}/plan`, { plan: plan("x"), save })).body.saves;
  assert.deepEqual([await put("a-1"), await put("a-2")], ["a-1", "a-2"]);
  for (let i = 1; i <= 120; i++) await put(`b-${i}`);
  assert.equal(await put("c-1"), "a-2 b-120 c-1");
});

test("a city deleted in the meantime: whatever was going there says so, and nothing is stored", async () => {
  const id = await newTrip();
  const add = async (kind: string, body: object, trip = id) => (await call("POST", `/trips/${trip}/${kind}`, body)).body.id;
  const gone = await add("legs", { city: "Rome" });
  const place = await add("places", { name: "Forum", leg_id: gone });
  await call("DELETE", `/legs/${gone}`);
  const elsewhere = await add("legs", { city: "Oslo" }, await newTrip());
  const all = () => ["places", "expenses", "bookings"].map((t) => db.prepare(`SELECT * FROM ${t} WHERE trip_id = ?`).all(id));
  const was = all();
  for (const leg_id of [gone, elsewhere]) {
    for (const [method, url, body] of [
      ["POST", `/trips/${id}/expenses`, { title: "Lunch", amount: 9 }], ["POST", `/trips/${id}/bookings`, { title: "Hotel" }],
      ["POST", `/trips/${id}/places`, { name: "Trevi" }], ["PUT", `/places/${place}`, { name: "Moved" }],
      ["POST", `/trips/${id}/places/import`, { items: [{ name: "Trevi" }] }],
    ] as const) {
      const r = await call(method, url, { ...body, leg_id });
      assert.deepEqual([r.status, r.body.error], [404, "That city was deleted in the meantime, so this wasn't saved."], `${method} ${url}`);
    }
  }
  assert.deepEqual(all(), was);
  assert.equal((await call("PUT", `/places/${place}`, { leg_id: null })).status, 200);
});

test("trip details: what somebody else wrote in the same field meanwhile isn't replaced unseen", async () => {
  const id = await newTrip();
  const put = (body: object) => call("PUT", `/trips/${id}`, body);
  await put({ name: "Theirs", budget: 100 });
  const refused = await put({ name: "Mine", notes: "mine", was: { name: "t", notes: "" } });
  assert.deepEqual([refused.status, refused.body.fields, refused.body.trip.name, refused.body.trip.notes], [409, ["name"], "Theirs", ""]);
  assert.equal((await put({ name: "Mine", notes: "mine", was: { name: "Theirs", notes: null } })).body.name, "Mine");
  // Another field, the same text, and an app from before this: saved.
  assert.equal((await put({ home_city: "Haifa", was: { home_city: null } })).status, 200);
  assert.equal((await put({ name: "Mine", was: { name: "t" } })).status, 200);
  assert.equal((await put({ name: "Old app" })).body.name, "Old app");
});

test("a booking, a place, a to-do: the same", async () => {
  const id = await newTrip();
  const booking = (await call("POST", `/trips/${id}/bookings`, { title: "Hotel", cost: 100, notes: "theirs" })).body.id;
  const put = (body: object) => call("PUT", `/bookings/${booking}`, body);
  const refused = await put({ notes: "mine", was: { notes: "" } });
  assert.deepEqual([refused.status, refused.body.fields, refused.body.now.notes], [409, ["notes"], "theirs"]);
  assert.equal((await put({ notes: "mine", was: { notes: "theirs" } })).body.notes, "mine");
  // The app sends what a field held as text, a price too.
  assert.equal((await put({ cost: 120, was: { cost: "100" } })).body.cost, 120);
  assert.equal((await put({ cost: 130, was: { cost: "100" } })).status, 409);
  assert.equal((await put({ cost: null, was: { cost: "120" } })).body.cost, null);
  assert.equal((await put({ cost: 90, was: { cost: "" } })).body.cost, 90);
  assert.equal((await put({ notes: "old app" })).body.notes, "old app");
});

test("an app from before this, which sends no base, saves as it always did", async () => {
  const id = await newTrip();
  await call("PUT", `/trips/${id}/plan`, { plan: plan("one"), mode: "manual" });
  const r = await call("PUT", `/trips/${id}/plan`, { plan: plan("two"), mode: "manual" });
  assert.deepEqual([r.status, r.body.revision, JSON.parse(r.body.plan_json).days[0].summary], [200, 2, "two"]);
});

test("everyone with the trip open hears of a save, with its version and nothing else", async () => {
  const id = await newTrip();
  const open = await listen(id);
  await until(() => open.heard.length === 2);
  assert.deepEqual(open.heard, [["job", null], ["plan", null]]);
  const r = await call("PUT", `/trips/${id}/plan`, { plan: plan("one"), base: null });
  await until(() => open.heard.length === 3);
  assert.deepEqual(open.heard[2], ["plan", { id: r.body.id, revision: 1 }]);
  await call("PUT", `/trips/${id}/plan`, { plan: plan("late"), base: null }); // refused
  ai = JSON.stringify(plan("generated"));
  await call("POST", `/trips/${id}/generate-plan`);
  await until(() => open.heard.length === 5);
  assert.deepEqual(open.heard.slice(3).map(([e, job]) => [e, job.status]), [["job", "running"], ["job", "done"]]);
  open.stop();
});

test("every day has an id wherever a plan comes from, so its review and chat find it", async () => {
  const id = await newTrip();
  const own = /^d[0-9a-f]{16}$/;
  const saved = await call("PUT", `/trips/${id}/plan`, { plan: { days: [{ date: "2026-12-01", items: [] }] }, base: null });
  assert.match(JSON.parse(saved.body.plan_json).days[0].id, own);

  // "Day 2": what a day is called on a trip without dates.
  const lunch = { title: "Lunch", known_as: "a model's own" };
  ai = JSON.stringify({ days: [{ id: "day-1", date: "2026-12-01", items: [null, lunch, lunch, { title: "Forum", place_id: 7 }] }, { id: "day-1", date: "Day 2" }] });
  await call("POST", `/trips/${id}/generate-plan`);
  await until(() => stored(id).id !== saved.body.id);
  const { days } = JSON.parse(stored(id).plan_json);
  assert.ok(days.every((d: any) => own.test(d.id)) && days[0].id !== days[1].id, "a model's own ids repeat from plan to plan");
  assert.deepEqual(days.map((d: any) => [d.date, (d.items ?? []).length]), [["2026-12-01", 3], ["Day 2", 0]]);
  // And a key on every stop that nothing else tells from the next one, for the app to know them by.
  assert.deepEqual(days[0].items.map((it: any) => it.known_as), [`${days[0].id}-0`, `${days[0].id}-1`, undefined]);

  ai = '{"verdict":"Calm.","load":"light","points":[]}';
  const review = await call("POST", `/trips/${id}/plan/day-advice`, { day_id: days[0].id });
  assert.deepEqual([review.status, review.body.advice?.verdict], [200, "Calm."]);

  const text = "```json\n" + JSON.stringify({ format: "tripplanner-import/v1", name: "In", plan: { days: [{ date: "2026-12-07", items: [{ title: "Lunch" }] }] } }) + "\n```";
  const imported = await call("POST", "/import/conversation", { text });
  const [first] = JSON.parse(stored(imported.body.trip_id).plan_json).days;
  assert.match(first.id, own);
  assert.equal(first.items[0].known_as, `${first.id}-0`);
});

test("an AI answer that isn't a plan leaves the plan alone and says so", async () => {
  const id = await newTrip();
  await call("PUT", `/trips/${id}/plan`, { plan: plan("mine"), base: null });
  const was = stored(id);
  for (const answer of ['{"note":"I can\'t help with that."}', '{"days":[]}', '{"days":["Rest",null]}']) {
    ai = answer;
    const { body: job } = await call("POST", `/trips/${id}/generate-plan`);
    const done: any = await until(() => db.prepare("SELECT * FROM plan_jobs WHERE id = ? AND status != 'running'").get(job.id) as any);
    assert.deepEqual([done.status, done.error], ["error", "The AI's answer had no days in it, so nothing was changed. Try again."]);
    assert.deepEqual(stored(id), was);
  }
  assert.equal((await call("PUT", `/trips/${id}/plan`, { plan: { days: [null] } })).status, 400);
});

test("the advice knows which version of the plan it is about, and new advice is about this one", async () => {
  const id = await newTrip();
  const lunch = { time: "12:00", kind: "meal", title: "Lunch" };
  ai = JSON.stringify({ ...plan("one"), days: [{ date: "2026-12-01", items: [lunch] }], overall: "Fine." }); // for the plan and for the advisor
  await call("POST", `/trips/${id}/generate-plan`);
  const made = await until(() => stored(id));
  assert.match(made.plan_json, /known_as/);
  assert.match(asked, /Lunch/);
  assert.doesNotMatch(asked, /known_as/, "nor in the review a new plan comes with");
  assert.deepEqual([made.revision, made.advised_revision], [1, 1]);
  const edited = { ...plan("edited"), notes: "" };
  Object.assign(edited.days[0], { items: [{ time: "12:00", kind: "meal", title: "Sushi with Noa", known_as: "x7k2-9q" }] });
  await call("PUT", `/trips/${id}/plan`, { plan: edited, base: { id: made.id, revision: 1 } });
  assert.deepEqual([stored(id).revision, stored(id).advised_revision], [2, 1]);
  await call("POST", `/trips/${id}/advise`);
  await until(() => stored(id).advised_revision === 2);
  assert.match(asked, /Sushi with Noa/);
  assert.doesNotMatch(asked, /known_as|x7k2/, "what the app tells stops apart by is nothing to review");
  assert.equal(stored(id).revision, 2, "advice isn't an edit: nobody's save should be refused over it");
});

test("an AI answer without a review in it leaves the review alone and says so", async () => {
  const id = await newTrip();
  ai = JSON.stringify({ ...plan("one"), overall: "Rest after the Forum." });
  await call("POST", `/trips/${id}/generate-plan`);
  const was = await until(() => stored(id));
  for (const answer of ["[]", "{}", '{"error":"I cannot review this plan"}', '{"overall":null}', '{"overall":"","pacing_alerts":[],"day_notes":[]}']) {
    ai = answer;
    const { body: job } = await call("POST", `/trips/${id}/advise`);
    const done: any = await until(() => db.prepare("SELECT * FROM plan_jobs WHERE id = ? AND status != 'running'").get(job.id) as any);
    assert.deepEqual([done.status, done.error], ["error", "The AI's answer had no review in it, so nothing was changed. Try again."]);
    assert.deepEqual(stored(id), was);
  }
  // With a new plan, that is a plan without a review yet.
  ai = JSON.stringify(plan("two"));
  await call("POST", `/trips/${id}/generate-plan`);
  const next = await until(() => stored(id).id !== was.id && stored(id));
  assert.deepEqual([next.advisor_json, next.advised_revision], [null, null]);
});

test("auto-replan never replaces a plan edited by hand, even one this phone hasn't heard of", async () => {
  const id = await newTrip();
  ai = JSON.stringify(plan("generated"));
  const jobs = () => (db.prepare("SELECT COUNT(*) AS n FROM plan_jobs WHERE trip_id = ? AND status != 'running'").get(id) as any).n;
  await call("POST", `/trips/${id}/generate-plan`, { auto: true });
  await until(() => jobs() === 1);
  await call("PUT", `/trips/${id}/plan`, { plan: plan("by hand"), mode: "manual" });
  await call("PUT", `/trips/${id}`, { notes: "slower mornings" }); // and out of date since
  const asked = await call("POST", `/trips/${id}/generate-plan`, { auto: true });
  assert.deepEqual([asked.status, asked.body, jobs(), stored(id).mode], [200, null, 1, "manual"]);
  await call("POST", `/trips/${id}/generate-plan`); // somebody pressed Regenerate
  await until(() => jobs() === 2);
  assert.equal(stored(id).mode, "llm");
});

test("auto-replan leaves a plan alone that somebody else has just made for the trip as it is", async () => {
  const id = await newTrip();
  ai = JSON.stringify(plan("generated"));
  const jobs = () => (db.prepare("SELECT COUNT(*) AS n FROM plan_jobs WHERE trip_id = ? AND status != 'running'").get(id) as any).n;
  await call("POST", `/trips/${id}/generate-plan`);
  await until(() => jobs() === 1);
  // A phone that was asleep still has the plan from before.
  assert.equal((await call("POST", `/trips/${id}/generate-plan`, { auto: true })).body, null);
  await call("PUT", `/trips/${id}`, { notes: "slower mornings" });
  assert.ok((await call("POST", `/trips/${id}/generate-plan`, { auto: true })).body.id);
  await until(() => jobs() === 2);
});

test("a day's review belongs to its trip, whatever another trip calls its days", async () => {
  const [a, b] = [await newTrip(), await newTrip()];
  for (const id of [a, b]) await call("PUT", `/trips/${id}/plan`, { plan: plan("same id"), base: null });
  ai = '{"verdict":"of A","load":"light","points":[]}';
  await call("POST", `/trips/${a}/plan/day-advice`, { day_id: "d1" });
  assert.equal((await call("GET", `/trips/${b}/plan/day-advice?day_id=d1`)).body.advice, null);
  ai = '{"verdict":"of B","load":"light","points":[]}';
  assert.equal((await call("POST", `/trips/${b}/plan/day-advice`, { day_id: "d1" })).body.advice.verdict, "of B");
  assert.equal((await call("GET", `/trips/${a}/plan/day-advice?day_id=d1`)).body.advice.verdict, "of A");
});

test("a plan stored before its days had ids: they are called the same on every read, and nothing is written", async () => {
  const id = await newTrip();
  const json = JSON.stringify({ days: [null, { date: "2026-12-01", items: [{ title: "Lunch" }] }, { id: "x", date: "2026-12-02" }, { id: "x", date: "2026-12-03" }] });
  db.prepare("INSERT INTO plans (trip_id, plan_version, plan_json) VALUES (?, 1, ?)").run(id, json);
  const days = async () => JSON.parse((await call("GET", `/trips/${id}`)).body.plan.plan_json).days;
  const read = async () => (await days()).map((d: any) => d.id);
  const ids = await read();
  assert.ok(ids.every(Boolean) && new Set(ids).size === 3);
  assert.deepEqual(await read(), ids);
  assert.ok(!("known_as" in (await days())[0].items[0]), "a key made of its place in the day would be another stop's tomorrow");
  assert.equal(stored(id).plan_json, json);
  ai = '{"verdict":"Calm.","load":"light","points":[]}';
  assert.equal((await call("POST", `/trips/${id}/plan/day-advice`, { day_id: ids[0] })).status, 200);
});

test("day ids: only missing, odd or repeated ones are filled in", () => {
  const doc = plan("a", "b");
  assert.equal(withDayIds(doc), doc, "nothing missing: the same object");
  const fixed = withDayIds({ days: [{ id: "d1" }, { id: "d1" }, { id: 7 }, {}] as any[], notes: "n" });
  assert.equal(fixed.days[0].id, "d1");
  assert.equal(new Set(fixed.days.map((d) => d.id)).size, 4);
  assert.equal(fixed.notes, "n");
  assert.ok(withDayIds(doc, true).days.every((d, i) => d.id !== doc.days[i].id));
  assert.deepEqual([{}, null, { days: "x" }, { days: [null] }, { days: [[]] }, { days: [] }].map(isPlan), [false, false, false, false, false, true]);
});
