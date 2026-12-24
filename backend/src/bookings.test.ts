// Run: cd backend && npm test
// The booking fields the planner is never told (city, cost, currency, link, reference, the day it was paid) don't
// mark the plan out of date: with auto-replan on, that used to spend an AI call and replace the plan. A real API
// on a throwaway database, over HTTP.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tripplanner-bookings-test-"));
process.env.DATA_DIR = dataDir;

let server: http.Server;
let base = "";
let cookie = "";
let tripId = 0;
async function call(method: string, url: string, body?: unknown) {
  const r = await fetch(`${base}${url}`, {
    method, headers: { "content-type": "application/json", cookie }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  cookie = r.headers.get("set-cookie")?.split(";")[0] || cookie;
  assert.equal(r.status, 200, `${method} ${url} answered ${r.status}`);
  return r.json() as Promise<any>;
}
const version = async () => (await call("GET", `/api/trips/${tripId}`)).trip.plan_version as number;

before(async () => {
  const express = (await import("express")).default;
  const { api } = await import("./routes.js");
  const { authRouter } = await import("./authRoutes.js");
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter);
  app.use("/api", api);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await call("POST", "/api/auth/setup", { email: "a@example.com", password: "password1" });
  tripId = (await call("POST", "/api/trips", { name: "T" })).id;
});
after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("a booking's paid day is kept, can be cleared, and leaves the plan up to date", async () => {
  const b = await call("POST", `/api/trips/${tripId}/bookings`, { title: "Hotel", date: "2026-12-01", cost: 41000, currency: "JPY" });
  assert.equal(b.paid_date, null);
  const v = await version();
  assert.equal((await call("PUT", `/api/bookings/${b.id}`, { paid_date: "2026-08-14" })).paid_date, "2026-08-14");
  assert.equal((await call("GET", `/api/trips/${tripId}`)).bookings[0].paid_date, "2026-08-14");
  assert.equal((await call("PUT", `/api/bookings/${b.id}`, { paid_date: null })).paid_date, null);
  assert.equal(await version(), v);
});

test("only what the planner is told about a booking marks the plan out of date", async () => {
  const leg = await call("POST", `/api/trips/${tripId}/legs`, { city: "Kanazawa" });
  const b = await call("POST", `/api/trips/${tripId}/bookings`, { title: "Train", date: "2026-12-06" });
  let v = await version();
  for (const body of [{ leg_id: leg.id }, { cost: 14380 }, { currency: "JPY" }, { url: "https://example.com" }, { ref: "ABC123" }, { cost: 1, ref: "X", paid_date: "2026-08-14" }]) {
    await call("PUT", `/api/bookings/${b.id}`, body);
    assert.equal(await version(), v, JSON.stringify(body));
  }
  for (const body of [{ title: "Hikari" }, { kind: "train" }, { date: "2026-12-07" }, { end_date: "2026-12-08" }, { notes: "Seats 4A, 4B" }, { cost: 2, date: "2026-12-06" }]) {
    await call("PUT", `/api/bookings/${b.id}`, body);
    assert.equal(await version(), ++v, JSON.stringify(body));
  }
});
