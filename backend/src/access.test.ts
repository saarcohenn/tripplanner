// Run: cd backend && npm test
// Who may see and change a trip: somebody it isn't shared with gets nothing from any route, and somebody
// with view-only access changes nothing. Over HTTP, on a database of its own; nothing leaves the machine.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tripplanner-access-test-"));
process.env.DATA_DIR = dataDir;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init: any) => {
  if (String(url).startsWith("http://127.0.0.1")) return realFetch(url, init);
  throw new Error(`no network in tests: ${url}`);
}) as typeof fetch;

type Who = "owner" | "viewer" | "stranger";
type Request = [method: string, url: string, body?: unknown];
let base = "";
let db: typeof import("./db.js").db;
let server: http.Server;
const cookies: Record<string, string> = {};
const users: Record<string, number> = {};
/** Things in the shared trip, by what they are, and "room" and "trip". */
const ids: Record<string, number> = {};

async function call(as: Who, method: string, url: string, body: unknown = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/api${url}`, {
    method, headers: { cookie: cookies[as], "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000), // a trip's events, let through by mistake, never end
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const TABLES = ["trips", "legs", "places", "todos", "expenses", "bookings", "plans", "plan_chat", "plan_jobs", "rooms", "room_members"];
const everything = () => JSON.stringify(TABLES.map((t) => db.prepare(`SELECT * FROM ${t}`).all()));

const CHILDREN: [string, object][] = [
  ["legs", { city: "Rome" }], ["places", { name: "Forum" }], ["todos", { text: "Pack" }],
  ["expenses", { title: "Lunch", amount: 1 }], ["bookings", { title: "Hotel" }],
];
const plan = (summary: string) => ({ plan: { days: [{ id: "d", date: "2026-12-01", items: [], summary }] } });

before(async () => {
  ({ db } = await import("./db.js"));
  const { api } = await import("./routes.js");
  const { createSession } = await import("./auth.js");
  const { ensurePersonalRoom } = await import("./rooms.js");
  for (const name of ["owner", "viewer", "stranger"]) {
    users[name] = Number(db.prepare(
      "INSERT INTO users (email, password_hash, status, llm_provider, llm_api_key, llm_model) VALUES (?, 'x', 'approved', 'anthropic', 'k', 'm')"
    ).run(`${name}@example.com`).lastInsertRowid);
    ensurePersonalRoom(users[name], "", name);
    cookies[name] = `sid=${createSession(users[name])}`;
  }
  const app = express();
  app.use(express.json());
  app.use("/api", api);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  ids.room = (await call("owner", "GET", "/rooms")).body[0].id; // older than the others' own rooms
  db.prepare("INSERT INTO room_members (room_id, user_id, role) VALUES (?, ?, 'viewer')").run(ids.room, users.viewer);
  ids.trip = (await call("owner", "POST", "/trips", { name: "Trip" })).body.id;
  for (const [kind, body] of CHILDREN) ids[kind] = (await call("owner", "POST", `/trips/${ids.trip}/${kind}`, body)).body.id;
  assert.equal((await call("owner", "PUT", `/trips/${ids.trip}/plan`, plan("ours"))).status, 200);
});

after(() => {
  server.closeAllConnections();
  server.close();
  globalThis.fetch = realFetch;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function reads(): Request[] {
  const trip = `/trips/${ids.trip}`;
  return [
    trip, `${trip}/plan/chat?day_id=d`, `${trip}/plan/day-advice?day_id=d`, `${trip}/plan-job`, `${trip}/events`,
    `/places/${ids.places}/insight`, `/places/${ids.places}/photo`, `/rooms/${ids.room}/members`,
  ].map((url) => ["GET", url]);
}

function writes(as: Who): Request[] {
  const trip = `/trips/${ids.trip}`;
  return [
    ["PUT", trip, { name: "X" }],
    ["PUT", `${trip}/room`, { room_id: db.prepare("SELECT id FROM rooms WHERE owner_id = ?").pluck().get(users[as]) }],
    ...CHILDREN.flatMap(([kind, body]): Request[] => [
      ["POST", `${trip}/${kind}`, body], ["PUT", `/${kind}/${ids[kind]}`, body], ["DELETE", `/${kind}/${ids[kind]}`],
    ]),
    ["PUT", `${trip}/plan`, plan("not yours")],
    ["POST", `${trip}/generate-plan`],
    ["POST", `${trip}/advise`],
    ["POST", `${trip}/plan/chat`, { day_id: "d", message: "x" }],
    ["DELETE", `${trip}/plan/chat?day_id=d`],
    ["POST", `${trip}/plan/day-advice`, { day_id: "d" }],
    ["POST", `/places/${ids.places}/insight`],
    ["POST", `${trip}/fetch-photos`],
    ["POST", `${trip}/places/assign-legs`, { mode: "auto" }],
    ["POST", `${trip}/places/import-link`, { url: "https://maps.app.goo.gl/x" }],
    ["POST", `${trip}/places/import`, { items: [{ name: "X" }] }],
    ["POST", `${trip}/import/preview`, { text: "We go to Rome for a week in March, please" }],
    ["POST", `${trip}/import/apply`, { places: [{ name: "X" }] }],
    ["POST", `/rooms/${ids.room}/invite`, { user_id: users.stranger, role: "editor" }],
    ["PUT", `/rooms/${ids.room}/members/${users.viewer}/role`, { role: "editor" }],
    ["DELETE", `/rooms/${ids.room}/members/${users.owner}`],
    ["DELETE", trip],
  ];
}

/** Those of the requests that weren't refused. */
async function letThrough(as: Who, requests: Request[]) {
  const through: string[] = [];
  for (const [method, url, body] of requests) {
    const r = await call(as, method, url, body);
    if (r.status !== 403 && r.status !== 404) through.push(`${method} ${url}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  return through;
}

test("somebody it isn't shared with reads and changes nothing", async () => {
  const was = everything();
  // Reading a file with places in it is part of an import, and changes nothing by itself.
  assert.deepEqual(await letThrough("stranger", [...reads(), ...writes("stranger"), ["POST", `/trips/${ids.trip}/places/import-preview`, { text: "{}" }]]), []);
  assert.equal(everything(), was);
});

test("somebody with view-only access changes nothing", async () => {
  const was = everything();
  assert.deepEqual(await letThrough("viewer", writes("viewer")), []);
  assert.equal(everything(), was);
});

test("a new trip goes to a room where whoever adds it may change things, not to one they only view", async () => {
  const text = '```json\n{"format":"tripplanner-import/v1","trip":{"name":"Imported"}}\n```';
  const added = [
    (await call("viewer", "POST", "/trips", { name: "Mine" })).body.id,
    (await call("viewer", "POST", "/import/conversation", { text })).body.trip_id,
  ];
  for (const id of added) assert.equal((await call("viewer", "PUT", `/trips/${id}`, { notes: "ours" })).status, 200);
  assert.deepEqual(await letThrough("viewer", [
    ["POST", "/trips", { name: "Theirs", room_id: ids.room }], ["PUT", `/trips/${added[0]}/room`, { room_id: ids.room }],
  ]), []);
});

test("a cookie that can't be read is nobody's, not an error; another app's of the same name doesn't hide ours", async () => {
  const status = async (cookie: string) => (await fetch(`${base}/api/trips`, { headers: { cookie } })).status;
  for (const other of ["theme=dark; sid=%zz", "sid=s%3Aabc.def", "sid=", "my-sid=x"]) {
    assert.equal(await status(other), 401, other);
    for (const both of [`${other}; ${cookies.owner}`, `${cookies.owner}; ${other}`]) assert.equal(await status(both), 200, both);
  }
});
