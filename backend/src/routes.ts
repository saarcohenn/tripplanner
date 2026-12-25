import { Router } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { db, bumpPlanVersion, getSetting, setSetting, seedDemoIfEmpty, DATA_DIR } from "./db.js";
import { complete, extractJson, listModels, loadLlmConfig, DEFAULT_MODELS } from "./llm.js";
import {
  planPrompt, advisorPrompt, dayAdvicePrompt, dayChatPrompt, importPrompt, insightPrompt, mergePrompt,
  DEFAULT_PLAN_SYSTEM_PROMPT, TripBundle,
} from "./prompts.js";
import { requireUser, requireAdmin, safeUser, hashPassword, parseSidCookie } from "./auth.js";
import { assertTripAccess, assertTripWrite, ensurePersonalRoom, roomIdsForUser } from "./rooms.js";
import { fetchSharedList } from "./gmapsList.js";
import { isPlan, withDayIds } from "./planDoc.js";
import { getHistory, getLatest, isIsoDate, MAX_DATES, MAX_SYMBOLS } from "./fx.js";
import { hhmmOrBlank as hhmm, sanitizeProposal, searchQueries, type Candidate } from "./dayChat.js";
import { once } from "./once.js";

export const api = Router();
api.use(requireUser);

// Place photos are fetched once from Google and cached to disk (inside the same persisted
// DATA_DIR volume as the SQLite DB) — there are never many places, so nothing evicts this.
const PHOTOS_DIR = path.join(DATA_DIR, "photos");
fs.mkdirSync(PHOTOS_DIR, { recursive: true });
const PHOTO_MIME_EXT: Record<string, string> = { "image/png": "png", "image/webp": "webp", "image/gif": "gif" };
const PHOTO_EXTS = ["jpg", "png", "webp", "gif"];

function photoHash(photoRef: string): string {
  return crypto.createHash("sha256").update(photoRef).digest("hex");
}

/** Any already-cached file for this photo ref, regardless of which extension it landed on. */
function findCachedPhoto(photoRef: string): string | null {
  const hash = photoHash(photoRef);
  for (const ext of PHOTO_EXTS) {
    const p = path.join(PHOTOS_DIR, `${hash}.${ext}`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function photoWritePath(photoRef: string, contentType: string): string {
  const ext = PHOTO_MIME_EXT[contentType] || "jpg";
  return path.join(PHOTOS_DIR, `${photoHash(photoRef)}.${ext}`);
}

function mimeForPath(p: string): string {
  const ext = path.extname(p).slice(1);
  return Object.entries(PHOTO_MIME_EXT).find(([, e]) => e === ext)?.[0] || "image/jpeg";
}

const wrap =
  (fn: (req: any, res: any) => Promise<void> | void) => async (req: any, res: any) => {
    try {
      await fn(req, res);
    } catch (e: any) {
      res.status(e.status || 500).json({ error: e.message || String(e) });
    }
  };

// ---------- admin: approve/reject signups, manage roles ----------
api.get("/admin/users", requireAdmin, wrap((_req, res) => {
  const users = db.prepare("SELECT * FROM users ORDER BY created_at DESC").all() as any[];
  res.json(users.map(safeUser));
}));

api.post("/admin/users/:id/approve", requireAdmin, wrap((req, res) => {
  const id = Number(req.params.id);
  db.prepare("UPDATE users SET status = 'approved' WHERE id = ?").run(id);
  const user = db.prepare("SELECT display_name, email FROM users WHERE id = ?").get(id) as { display_name: string; email: string };
  ensurePersonalRoom(id, user.display_name, user.email);
  res.json({ ok: true });
}));

api.post("/admin/users/:id/reject", requireAdmin, wrap((req, res) => {
  db.prepare("UPDATE users SET status = 'rejected' WHERE id = ?").run(Number(req.params.id));
  res.json({ ok: true });
}));

api.post("/admin/users/:id/role", requireAdmin, wrap((req, res) => {
  const id = Number(req.params.id);
  const role = req.body.role === "admin" ? "admin" : "user";
  if (role === "user") {
    const admins = (db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get() as { c: number }).c;
    const target = db.prepare("SELECT role FROM users WHERE id = ?").get(id) as { role: string } | undefined;
    if (target?.role === "admin" && admins <= 1) {
      throw Object.assign(new Error("Can't demote the last remaining admin"), { status: 400 });
    }
  }
  db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, id);
  res.json({ ok: true });
}));

/**
 * Set someone else's password.
 *
 * There is no self-service change and no email reset in this app, so an admin is the only way
 * back in for an account whose password is gone — which is also why this ends that account's
 * sessions: once it has been handed a new password, the devices still holding the old one
 * should not stay signed in. The admin doing it keeps their own session when they reset
 * themselves; logging yourself out of the tab you are working in helps nobody.
 */
api.post("/admin/users/:id/password", requireAdmin, wrap((req, res) => {
  const id = Number(req.params.id);
  const password = String(req.body.password ?? "");
  if (password.length < 8) {
    throw Object.assign(new Error("Password must be at least 8 characters"), { status: 400 });
  }
  const target = db.prepare("SELECT id FROM users WHERE id = ?").get(id) as { id: number } | undefined;
  if (!target) throw Object.assign(new Error("User not found"), { status: 404 });

  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(password), id);
  const keep = req.user.id === id ? parseSidCookie(req) : null;
  const { changes } = keep
    ? db.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").run(id, keep)
    : db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
  res.json({ ok: true, sessions_ended: changes });
}));

// Approved-user lookup for the room-invite autocomplete (mirrors the Places name-search UX).
api.get("/users/search", wrap((req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json([]);
  const rows = db.prepare(
    `SELECT id, email, display_name FROM users
     WHERE status = 'approved' AND (email LIKE ? OR display_name LIKE ?)
     LIMIT 8`
  ).all(`${q}%`, `${q}%`);
  res.json(rows);
}));

// ---------- rooms: shared containers for trips, invite-only ----------
api.get("/rooms", wrap((req, res) => {
  const rooms = db.prepare(
    `SELECT r.* FROM rooms r JOIN room_members m ON m.room_id = r.id WHERE m.user_id = ? ORDER BY r.id`
  ).all(req.user.id);
  res.json(rooms);
}));

api.post("/rooms", wrap(once((req, res) => {
  const name = String(req.body.name || "").trim();
  if (!name) throw Object.assign(new Error("name is required"), { status: 400 });
  const r = db.prepare("INSERT INTO rooms (name, owner_id) VALUES (?, ?)").run(name, req.user.id);
  db.prepare("INSERT INTO room_members (room_id, user_id, role) VALUES (?, ?, 'owner')").run(r.lastInsertRowid, req.user.id);
  res.json(db.prepare("SELECT * FROM rooms WHERE id = ?").get(r.lastInsertRowid));
})));

function assertRoomMember(userId: number, roomId: number) {
  const member = db.prepare("SELECT role FROM room_members WHERE room_id = ? AND user_id = ?").get(roomId, userId) as { role: string } | undefined;
  if (!member) throw Object.assign(new Error("Room not found"), { status: 404 });
  return member;
}

api.get("/rooms/:id/members", wrap((req, res) => {
  const roomId = Number(req.params.id);
  assertRoomMember(req.user.id, roomId);
  const members = db.prepare(
    `SELECT u.id, u.email, u.display_name, m.role FROM room_members m JOIN users u ON u.id = m.user_id
     WHERE m.room_id = ? ORDER BY m.role, u.display_name`
  ).all(roomId);
  res.json(members);
}));

api.post("/rooms/:id/invite", wrap(once((req, res) => {
  const roomId = Number(req.params.id);
  const me = assertRoomMember(req.user.id, roomId);
  if (me.role !== "owner") throw Object.assign(new Error("Only the room owner can invite members"), { status: 403 });
  const role = req.body.role === "viewer" ? "viewer" : "editor";
  let target: { id: number } | undefined;
  if (req.body.user_id) {
    target = db.prepare("SELECT id FROM users WHERE id = ? AND status = 'approved'").get(Number(req.body.user_id)) as any;
  } else {
    // Accept either an email or a display name (username) — whichever the invite box was typed with.
    const identifier = String(req.body.identifier ?? req.body.email ?? "").trim();
    if (!identifier) throw Object.assign(new Error("Enter an email or username"), { status: 400 });
    target = db.prepare(
      `SELECT id FROM users WHERE status = 'approved' AND (LOWER(email) = LOWER(?) OR LOWER(display_name) = LOWER(?))`
    ).get(identifier, identifier) as any;
  }
  if (!target) throw Object.assign(new Error("No approved user found with that email or username"), { status: 404 });
  const already = db.prepare("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?").get(roomId, target.id);
  if (already) throw Object.assign(new Error("Already a member of this room"), { status: 409 });
  db.prepare("INSERT INTO room_members (room_id, user_id, role) VALUES (?, ?, ?)").run(roomId, target.id, role);
  const room = db.prepare("SELECT name FROM rooms WHERE id = ?").get(roomId) as { name: string };
  const inviter = req.user.display_name || req.user.email;
  db.prepare("INSERT INTO notifications (user_id, message) VALUES (?, ?)").run(
    target.id, `${inviter} added you to "${room.name}" as ${role === "viewer" ? "a viewer" : "an editor"}.`
  );
  res.json({ ok: true, room: roomId, user: target.id });
}, ({ room, user }) => !user || !!db.prepare("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?").get(room, user))));

// ---------- in-app notifications ----------
api.get("/notifications", wrap((req, res) => {
  const items = db.prepare(
    "SELECT id, message, created_at, read_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 20"
  ).all(req.user.id);
  const unread = (db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL").get(req.user.id) as { c: number }).c;
  res.json({ items, unread });
}));

api.post("/notifications/read-all", wrap((req, res) => {
  db.prepare("UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL").run(req.user.id);
  res.json({ ok: true });
}));

api.put("/rooms/:id/members/:userId/role", wrap((req, res) => {
  const roomId = Number(req.params.id);
  const targetId = Number(req.params.userId);
  const me = assertRoomMember(req.user.id, roomId);
  if (me.role !== "owner") throw Object.assign(new Error("Only the room owner can change roles"), { status: 403 });
  const room = db.prepare("SELECT owner_id FROM rooms WHERE id = ?").get(roomId) as { owner_id: number };
  if (targetId === room.owner_id) throw Object.assign(new Error("Can't change the owner's role"), { status: 400 });
  const role = req.body.role === "viewer" ? "viewer" : "editor";
  db.prepare("UPDATE room_members SET role = ? WHERE room_id = ? AND user_id = ?").run(role, roomId, targetId);
  res.json({ ok: true });
}));

api.delete("/rooms/:id/members/:userId", wrap((req, res) => {
  const roomId = Number(req.params.id);
  const targetId = Number(req.params.userId);
  const me = assertRoomMember(req.user.id, roomId);
  if (targetId !== req.user.id && me.role !== "owner") {
    throw Object.assign(new Error("Only the room owner can remove other members"), { status: 403 });
  }
  const room = db.prepare("SELECT owner_id FROM rooms WHERE id = ?").get(roomId) as { owner_id: number };
  if (targetId === room.owner_id) throw Object.assign(new Error("Can't remove the room's owner"), { status: 400 });
  db.prepare("DELETE FROM room_members WHERE room_id = ? AND user_id = ?").run(roomId, targetId);
  res.json({ ok: true });
}));

function getBundle(tripId: number): TripBundle {
  const trip = db.prepare("SELECT * FROM trips WHERE id = ?").get(tripId);
  if (!trip) {
    const err: any = new Error("Trip not found");
    err.status = 404;
    throw err;
  }
  // Imports used to store whatever they were given, and a column can hold text where a number
  // belongs ("35.7N", "€120"): a map throws on it and takes its page down, and in a sum it's NaN.
  // Every page and prompt reads the trip here, so this is where it's read as "not known". The rows
  // themselves are left as they are.
  const legs = db.prepare("SELECT * FROM legs WHERE trip_id = ? ORDER BY seq, id").all(tripId).map((l: any) => located(l));
  const places = db.prepare("SELECT * FROM places WHERE trip_id = ? ORDER BY id").all(tripId)
    .map((p: any) => ({ ...located(p), duration_min: numOrNull(p.duration_min) ?? 90 }));
  const bookings = db.prepare("SELECT * FROM bookings WHERE trip_id = ? ORDER BY date, id").all(tripId)
    .map((b: any) => ({ ...b, cost: numOrNull(b.cost) }));
  return { trip, legs, places, bookings };
}

/** The room a new trip or an import goes to: the one asked for, else the first this account may change
 *  trips in. In one it can only view, its maker couldn't change or delete the trip they just made. */
function roomForNew(userId: number, asked: unknown): number {
  const rooms = db.prepare("SELECT room_id FROM room_members WHERE user_id = ? AND role != 'viewer' ORDER BY room_id")
    .all(userId) as { room_id: number }[];
  const room = asked ? rooms.find((r) => r.room_id === Number(asked)) : rooms[0];
  if (!room && asked) throw Object.assign(new Error("You need edit access in that room"), { status: 403 });
  if (!room) throw Object.assign(new Error("No room available for this account"), { status: 400 });
  return room.room_id;
}

/** For once(): whether what an earlier save added is still there. */
const still = (table: string, id = "id") => (added: any) =>
  !!db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(added[id]);
/** The same for a save that adds several things, its answer listing them as `rows`: until the last is gone. */
type Row = [table: string, id: number | bigint];
const anyStill = ({ rows = [] }: { rows?: Row[] }) => !rows.length || rows.some(([table, id]) => still(table)({ id }));

// ---------- trips (scoped to rooms the caller belongs to) ----------
api.get("/trips", wrap((req, res) => {
  const rooms = roomIdsForUser(req.user.id);
  if (rooms.length === 0) return res.json([]);
  seedDemoIfEmpty(rooms[0]);
  const placeholders = rooms.map(() => "?").join(",");
  // my_role rides along so the client can tell a read-only trip apart before it tries to write
  // to one. Every mutating route still checks for itself — this only spares the pointless 403.
  res.json(db.prepare(
    `SELECT t.*, r.name AS room_name, r.owner_id AS room_owner_id, ou.display_name AS room_owner_name,
       (SELECT COUNT(*) FROM room_members WHERE room_id = r.id) AS room_member_count,
       (SELECT role FROM room_members WHERE room_id = r.id AND user_id = ?) AS my_role
     FROM trips t
     JOIN rooms r ON r.id = t.room_id
     LEFT JOIN users ou ON ou.id = r.owner_id
     WHERE t.room_id IN (${placeholders}) ORDER BY t.created_at DESC`
  ).all(req.user.id, ...rooms));
}));

api.post("/trips", wrap(once((req, res) => {
  const { name, trip_type = "round", start_date = null, end_date = null, home_city = "", budget = null, currency = "USD", notes = "" } = req.body;
  if (!name) throw Object.assign(new Error("name is required"), { status: 400 });
  const roomId = roomForNew(req.user.id, req.body.room_id);
  const r = db.prepare(
    `INSERT INTO trips (name, trip_type, start_date, end_date, home_city, budget, currency, notes, room_id) VALUES (?,?,?,?,?,?,?,?,?)`
  ).run(name, trip_type, start_date, end_date, home_city, budget, currency, notes, roomId);
  res.json(db.prepare("SELECT * FROM trips WHERE id = ?").get(r.lastInsertRowid));
}, still("trips"))));

api.get("/trips/:id", wrap((req, res) => {
  assertTripAccess(req.user.id, Number(req.params.id));
  const b = getBundle(Number(req.params.id));
  const todos = db.prepare("SELECT * FROM todos WHERE trip_id = ? ORDER BY done, due_date, id").all(req.params.id);
  const expenses = db.prepare("SELECT * FROM expenses WHERE trip_id = ? ORDER BY date, id").all(req.params.id);
  res.json({ ...b, todos, expenses, plan: latestPlan(Number(req.params.id)) });
}));

/** Which of these fields somebody else has changed since typing in them began (`was`: what they held then). */
const changedMeanwhile = (fields: string[], now: Record<string, unknown>, body: any) => {
  const same = (a: unknown, b: unknown) => String(a ?? "") === String(b ?? "");
  const was = body.was ?? {};
  return fields.filter((f) => f in was && !same(now[f], was[f]) && !same(now[f], body[f]));
};

api.put("/trips/:id", wrap((req, res) => {
  const id = Number(req.params.id);
  assertTripWrite(req.user.id, id);
  const fields = ["name", "trip_type", "start_date", "end_date", "home_city", "home_airport", "budget", "currency", "notes", "stage"];
  const sets = fields.filter((f) => f in req.body);
  // `was`: what these fields held when typing in them began. What somebody else has written in one of
  // them since isn't replaced unseen: nothing is written, and the app asks first. An app from before
  // this sends no `was`, and its save counts as it always did.
  const now = db.prepare("SELECT * FROM trips WHERE id = ?").get(id) as Record<string, unknown>;
  const theirs = changedMeanwhile(sets, now, req.body);
  if (theirs.length) return void res.status(409).json({ error: "Somebody else changed this meanwhile.", fields: theirs, trip: now });
  if (sets.length) {
    db.prepare(`UPDATE trips SET ${sets.map((f) => `${f} = ?`).join(", ")} WHERE id = ?`)
      .run(...sets.map((f) => req.body[f]), id);
    bumpPlanVersion(id);
  }
  res.json(db.prepare("SELECT * FROM trips WHERE id = ?").get(id));
}));

api.delete("/trips/:id", wrap((req, res) => {
  assertTripWrite(req.user.id, Number(req.params.id));
  db.prepare("DELETE FROM trips WHERE id = ?").run(req.params.id);
  res.json({ ok: true });
}));

// Moves a trip into a different room the caller can edit in — this is how a trip actually gets
// shared: create/import it normally (lands in your personal room), then move it into a shared room.
api.put("/trips/:id/room", wrap((req, res) => {
  const id = Number(req.params.id);
  assertTripWrite(req.user.id, id);
  const targetRoomId = Number(req.body.room_id);
  if (!targetRoomId) throw Object.assign(new Error("room_id is required"), { status: 400 });
  const role = db.prepare("SELECT role FROM room_members WHERE room_id = ? AND user_id = ?").get(targetRoomId, req.user.id) as
    | { role: string }
    | undefined;
  if (!role || role.role === "viewer") throw Object.assign(new Error("You need edit access in the destination room"), { status: 403 });
  db.prepare("UPDATE trips SET room_id = ? WHERE id = ?").run(targetRoomId, id);
  res.json(db.prepare("SELECT * FROM trips WHERE id = ?").get(id));
}));

// ---------- generic child-collection CRUD (legs, places, todos, bookings) ----------
type ChildSpec = {
  table: string; fields: string[]; affectsPlan: boolean;
  /** Fields the planner is never told (bundleText in prompts.ts): editing only these leaves the plan up to date. */
  planIgnores?: string[];
};
/** Fields normalised through hhmm() on the way in, so a bad clock value lands as blank. */
const TIME_FIELDS = new Set(["arrive_time", "depart_time"]);
const cellValue = (col: string, v: unknown) => {
  if (TIME_FIELDS.has(col)) return hhmm(v);
  if (col !== "lat" && col !== "lng") return v;
  // null clears a location. Anything that isn't one is refused, not blanked: that would wipe a good one.
  if (v === null || v === "") return null;
  const n = col === "lat" ? latitude(v) : longitude(v);
  if (n == null) {
    throw Object.assign(new Error("That location isn't valid: latitude goes from -90 to 90, longitude from -180 to 180."), { status: 400 });
  }
  return n;
};
const children: Record<string, ChildSpec> = {
  legs: { table: "legs", fields: ["seq", "city", "country", "airport", "arrive_date", "arrive_time", "depart_date", "depart_time", "transport", "lat", "lng", "notes"], affectsPlan: true },
  places: { table: "places", fields: ["leg_id", "name", "category", "lat", "lng", "duration_min", "priority", "status", "notes", "gmaps_url", "google_place_id", "photo_ref"], affectsPlan: true },
  todos: { table: "todos", fields: ["text", "category", "due_date", "done"], affectsPlan: false },
  expenses: { table: "expenses", fields: ["leg_id", "category", "title", "amount", "currency", "date", "notes"], affectsPlan: false },
  bookings: { table: "bookings", fields: ["leg_id", "kind", "title", "ref", "url", "date", "end_date", "cost", "currency", "paid_date", "notes"], affectsPlan: true,
    planIgnores: ["leg_id", "ref", "url", "cost", "currency", "paid_date"] },
};

/** Somebody may have deleted the city since the page read the trip. */
const assertCity = (tripId: number, legId: unknown) => {
  if (legId == null || db.prepare("SELECT 1 FROM legs WHERE id = ? AND trip_id = ?").get(legId, tripId)) return;
  throw Object.assign(new Error("That city was deleted in the meantime, so this wasn't saved."), { status: 404 });
};

for (const [name, spec] of Object.entries(children)) {
  api.post(`/trips/:tripId/${name}`, wrap(once((req, res) => {
    const tripId = Number(req.params.tripId);
    assertTripWrite(req.user.id, tripId);
    const body = { ...req.body };
    // A new city goes last. Older apps send their own count of the cities instead, which puts it
    // in the middle once a few have been deleted.
    if (name === "legs" && body.seq == null) {
      body.seq = (db.prepare("SELECT COALESCE(MAX(seq), -1) + 1 AS n FROM legs WHERE trip_id = ?").get(tripId) as { n: number }).n;
    }
    const cols = spec.fields.filter((f) => f in body);
    if (cols.includes("leg_id")) assertCity(tripId, body.leg_id);
    const r = db.prepare(
      `INSERT INTO ${spec.table} (trip_id${cols.map((c) => `, ${c}`).join("")}) VALUES (?${", ?".repeat(cols.length)})`
    ).run(tripId, ...cols.map((c) => cellValue(c, body[c])));
    if (spec.affectsPlan) bumpPlanVersion(tripId);
    res.json(db.prepare(`SELECT * FROM ${spec.table} WHERE id = ?`).get(r.lastInsertRowid));
  }, still(spec.table))));

  api.put(`/${name}/:id`, wrap((req, res) => {
    const id = Number(req.params.id);
    const row: any = db.prepare(`SELECT * FROM ${spec.table} WHERE id = ?`).get(id);
    if (!row) throw Object.assign(new Error("not found"), { status: 404 });
    assertTripWrite(req.user.id, row.trip_id);
    const cols = spec.fields.filter((f) => f in req.body);
    const theirs = changedMeanwhile(cols, row, req.body); // as for the trip: the app asks first
    if (theirs.length) return void res.status(409).json({ error: "Somebody else changed this meanwhile.", fields: theirs, now: row });
    if (cols.includes("leg_id")) assertCity(row.trip_id, req.body.leg_id);
    if (cols.length) {
      db.prepare(`UPDATE ${spec.table} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`)
        .run(...cols.map((c) => cellValue(c, req.body[c])), id);
      if (spec.affectsPlan && cols.some((c) => !spec.planIgnores?.includes(c))) bumpPlanVersion(row.trip_id);
    }
    res.json(db.prepare(`SELECT * FROM ${spec.table} WHERE id = ?`).get(id));
  }));

  api.delete(`/${name}/:id`, wrap((req, res) => {
    const row: any = db.prepare(`SELECT * FROM ${spec.table} WHERE id = ?`).get(Number(req.params.id));
    if (row) {
      assertTripWrite(req.user.id, row.trip_id);
      db.prepare(`DELETE FROM ${spec.table} WHERE id = ?`).run(row.id);
      if (spec.affectsPlan) bumpPlanVersion(row.trip_id);
    }
    res.json({ ok: true });
  }));
}

// ---------- plan generation + advisor (background jobs, pushed to clients over SSE) ----------
// LLM calls can take minutes on slow/high-end models — the route returns as soon as the job is
// queued, the work runs detached, and /trips/:id/events streams the result when it lands. This is
// what actually fixes the "Generate Plan" request dying mid-flight on slow models: the browser's
// HTTP request to us completes in milliseconds, so it has nothing left to time out on.
const tripListeners = new Map<number, Set<(event: "job" | "plan", data: unknown) => void>>();

function tell(tripId: number, event: "job" | "plan", data: unknown) {
  for (const fn of tripListeners.get(tripId) || []) fn(event, data);
}

/** Which version of the plan the trip has now: what open apps compare theirs with. */
function planMark(tripId: number) {
  return db.prepare("SELECT id, revision FROM plans WHERE trip_id = ? ORDER BY id DESC LIMIT 1").get(tripId) ?? null;
}

function latestJob(tripId: number) {
  return db.prepare("SELECT * FROM plan_jobs WHERE trip_id = ? ORDER BY id DESC LIMIT 1").get(tripId) ?? null;
}

// Only one plan/advisor job may run per trip at a time — starts a plan_jobs row, runs `work` in the
// background, and records done/error on completion. Returns the freshly-inserted row immediately.
function startJob(tripId: number, kind: "plan" | "advisor", work: () => Promise<{ planId: number }>) {
  const r = db.prepare(`INSERT INTO plan_jobs (trip_id, kind, status) VALUES (?, ?, 'running')`).run(tripId, kind);
  const job = latestJob(tripId);
  // Everyone with the trip open hears it now, not only whoever asked: a new plan replaces this one,
  // and what they change until it lands goes with the old one.
  tell(tripId, "job", job);
  void (async () => {
    try {
      const { planId } = await work();
      db.prepare("UPDATE plan_jobs SET status = 'done', plan_id = ?, finished_at = datetime('now') WHERE id = ?")
        .run(planId, r.lastInsertRowid);
    } catch (e: any) {
      db.prepare("UPDATE plan_jobs SET status = 'error', error = ?, finished_at = datetime('now') WHERE id = ?")
        .run(String(e.message || e).slice(0, 2000), r.lastInsertRowid);
    }
    tell(tripId, "job", latestJob(tripId));
  })();
  return job;
}

/** A plan the way the AI reviews it: the keys the app tells its stops apart by (known_as) are nothing to review. */
const shown = (plan: object) => JSON.stringify(plan, (key, value) => (key === "known_as" ? undefined : value));

/** The trip's review, out of the AI's answer. One without a review in it is an error: stored, it would
 *  replace the review from before with nothing. */
function review(answer: string): string {
  const advice = tidy(extractJson(answer));
  if (!["overall", "drop_suggestions", "pacing_alerts", "day_notes"].some((k) => advice[k]?.length)) {
    throw new Error("The AI's answer had no review in it, so nothing was changed. Try again.");
  }
  return JSON.stringify(advice);
}

api.post("/trips/:id/generate-plan", wrap(async (req, res) => {
  const tripId = Number(req.params.id);
  assertTripWrite(req.user.id, tripId);
  const b = getBundle(tripId);
  const existing: any = latestJob(tripId);
  if (existing?.status === "running") return void res.status(202).json(existing);
  // `auto`: no one asked, an app with auto-replan on saw that the trip had changed. One that just woke
  // up may not have heard yet that somebody edited the plan by hand, and that one is never replaced
  // unasked.
  // Nor is one that somebody else has already made for the trip as it is now.
  const latest = latestPlan(tripId);
  if (req.body?.auto === true && latest
    && (latest.mode === "manual" || latest.plan_version >= (b.trip as any).plan_version)) return void res.json(null);
  const user = req.user;
  const cfg = loadLlmConfig(user);

  const version = (b.trip as any).plan_version;
  const job = startJob(tripId, "plan", async () => {
    const p = planPrompt(b, user.plan_system_prompt);
    const raw = await complete(p.system, p.user, cfg, "plan", user.id);
    const answer = tidy(extractJson(raw));
    // Valid JSON that isn't a plan (an apology, the days under another name) used to replace the
    // plan and take the Plan page down, with Regenerate on it: no way back in the app.
    if (!answer.days?.length) throw new Error("The AI's answer had no days in it, so nothing was changed. Try again.");
    const plan = withDayIds(answer as { days: any[] }, true);

    // The advisor review is a separate, best-effort LLM call. A slow or failing advisor must never
    // throw away a plan that already took real time/money to generate — it's re-triggerable via /advise.
    let advisorJson: string | null = null;
    try {
      const a = advisorPrompt(b, shown(plan));
      const advRaw = await complete(a.system, a.user, cfg, "advisor", user.id);
      advisorJson = review(advRaw);
    } catch (e: any) {
      console.error(`Advisor review failed for trip ${tripId} (plan was still saved):`, e.message || e);
    }

    const r = db.prepare(
      `INSERT INTO plans (trip_id, plan_version, plan_json, advisor_json, advised_revision) VALUES (?,?,?,?,?)`
    ).run(tripId, version, JSON.stringify(plan), advisorJson, advisorJson && 1);
    // A generated plan moves the trip into the "planned" (green) stage.
    db.prepare("UPDATE trips SET stage = 'planned' WHERE id = ?").run(tripId);
    return { planId: Number(r.lastInsertRowid) };
  });
  res.status(202).json(job);
}));

api.post("/trips/:id/advise", wrap(async (req, res) => {
  const tripId = Number(req.params.id);
  assertTripWrite(req.user.id, tripId);
  const b = getBundle(tripId);
  const plan = latestPlan(tripId);
  if (!plan) throw Object.assign(new Error("Generate a plan first"), { status: 400 });
  const existing: any = latestJob(tripId);
  if (existing?.status === "running") return void res.status(202).json(existing);
  const user = req.user;
  const cfg = loadLlmConfig(user);

  const job = startJob(tripId, "advisor", async () => {
    const a = advisorPrompt(b, shown(JSON.parse(plan.plan_json)));
    const advRaw = await complete(a.system, a.user, cfg, "advisor", user.id);
    db.prepare("UPDATE plans SET advisor_json = ?, advised_revision = ? WHERE id = ?")
      .run(review(advRaw), plan.revision, plan.id);
    return { planId: plan.id };
  });
  res.status(202).json(job);
}));

// ---------- hand-built / hand-edited plans ----------
// The plan document is written whole rather than patched item by item: it's a few KB, every edit
// (drag, retime, delete) is one save, and an LLM plan and a hand-built one stay the exact same
// shape — so the advisor, the day cards and everything downstream work on either without caring.
api.put("/trips/:id/plan", wrap((req, res) => {
  const tripId = Number(req.params.id);
  assertTripWrite(req.user.id, tripId);
  if (!isPlan(req.body.plan)) {
    throw Object.assign(new Error("plan.days is required"), { status: 400 });
  }
  const trip: any = db.prepare("SELECT plan_version FROM trips WHERE id = ?").get(tripId);
  if (!trip) throw Object.assign(new Error("Trip not found"), { status: 404 });
  const mode = req.body.mode === "llm" ? "llm" : "manual";
  const existing = latestPlan(tripId);

  // Which plan this save was made from: { id, revision }, or null for "there was none". When the
  // trip has another one by now, somebody else saved in between. Nothing is written, and the plan
  // that's there goes back so the app can put the two together and send the result. An app from
  // before this sends no base and is saved as it always was.
  const { base } = req.body;
  if (base !== undefined && (base?.id !== existing?.id || base?.revision !== existing?.revision)) {
    return void res.status(409).json({ error: "The plan has changed since you opened it.", plan: existing });
  }

  // Saving by hand re-marks the plan as current: the user just reconciled it with whatever
  // changed, so the "plan is out of date" banner has nothing left to complain about.
  const json = JSON.stringify(withDayIds(req.body.plan));
  const { save } = req.body;
  const named = typeof save === "string" && /^[\w-]{1,40}$/.test(save) ? [save] : [];
  // The last save of each app (what's before the "-"): it has one on the road at a time, and never asks about an earlier one.
  const app = named[0]?.split("-")[0];
  const saves = [...(existing?.saves || "").split(" ").filter((n: string) => n.split("-")[0] !== app), ...named].slice(-100).join(" ").trim();
  if (existing) {
    db.prepare(
      `UPDATE plans SET plan_json = ?, mode = ?, plan_version = ?, edited_at = datetime('now'), revision = revision + 1, saves = ? WHERE id = ?`
    ).run(json, mode, trip.plan_version, saves, existing.id);
  } else {
    db.prepare(
      `INSERT INTO plans (trip_id, plan_version, plan_json, mode, edited_at, saves) VALUES (?,?,?,?,datetime('now'),?)`
    ).run(tripId, trip.plan_version, json, mode, saves);
  }
  db.prepare("UPDATE trips SET stage = 'planned' WHERE id = ?").run(tripId);
  res.json(latestPlan(tripId));
  // Every other app with this trip open reads it again; the one that saved already has it.
  tell(tripId, "plan", planMark(tripId));
}));

// ---------- per-day chat ----------
// The only part of the app that puts a place in front of you that you didn't pick — and it still
// cannot invent one. Everything schedulable is either already in the trip or was fetched here this
// turn (a real Places search, or a Maps list the traveller pasted). The model refers to candidates
// by an opaque ref and the server materialises them from its own record, so there is no field for
// a made-up restaurant to arrive in.

const MAPS_LIST_RE = /https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl\/maps|(?:www\.)?google\.[a-z.]+\/maps)\S*/gi;
const MAX_CANDIDATES = 60;

api.get("/trips/:id/plan/chat", wrap((req, res) => {
  const tripId = Number(req.params.id);
  assertTripAccess(req.user.id, tripId);
  const dayId = String(req.query.day_id || "");
  if (!dayId) throw Object.assign(new Error("day_id is required"), { status: 400 });
  res.json({
    messages: db.prepare(
      "SELECT id, role, content, created_at FROM plan_chat WHERE trip_id = ? AND day_id = ? ORDER BY id"
    ).all(tripId, dayId),
  });
}));

api.delete("/trips/:id/plan/chat", wrap((req, res) => {
  const tripId = Number(req.params.id);
  assertTripWrite(req.user.id, tripId);
  const dayId = String(req.query.day_id || "");
  if (!dayId) throw Object.assign(new Error("day_id is required"), { status: 400 });
  db.prepare("DELETE FROM plan_chat WHERE trip_id = ? AND day_id = ?").run(tripId, dayId);
  res.json({ ok: true });
}));

api.post("/trips/:id/plan/chat", wrap(once(async (req, res) => {
  const tripId = Number(req.params.id);
  assertTripWrite(req.user.id, tripId);
  const dayId = String(req.body.day_id || "");
  const message = String(req.body.message || "").trim();
  if (!dayId) throw Object.assign(new Error("day_id is required"), { status: 400 });
  if (!message) throw Object.assign(new Error("Say something first"), { status: 400 });

  const planRow = latestPlan(tripId);
  if (!planRow) throw Object.assign(new Error("This trip has no plan yet"), { status: 400 });
  let doc: any;
  try { doc = JSON.parse(planRow.plan_json); } catch { doc = null; }
  const day = (doc?.days || []).find((d: any) => d.id === dayId);
  if (!day) throw Object.assign(new Error("That day is no longer in the plan"), { status: 404 });

  const bundle = getBundle(tripId);
  const dayPlaces = (bundle.places as any[]).filter((p) => p.status === "active");
  const cfg = loadLlmConfig(req.user);

  const candidates: Candidate[] = [];
  const addCandidates = (rows: Omit<Candidate, "ref">[], prefix: string) => {
    for (const r of rows) {
      if (candidates.length >= MAX_CANDIDATES) return;
      candidates.push({ ...r, ref: `${prefix}${candidates.length + 1}` });
    }
  };

  // A Maps list pasted into the message is fetched before the model sees anything, so "replan the
  // day from this list" works on the actual list rather than on the model's idea of it.
  const listUrls = message.match(MAPS_LIST_RE) || [];
  for (const url of listUrls.slice(0, 2)) {
    try {
      const { listName, items } = await fetchSharedList(url);
      addCandidates(
        items.map((it) => ({
          name: it.name, address: it.address, lat: it.lat, lng: it.lng,
          google_place_id: "", gmaps_url: it.gmaps_url, via: listName ? `list "${listName}"` : "your list",
        })),
        "l"
      );
    } catch (e: any) {
      // A bad link shouldn't kill the turn — the model is told what came back, which is nothing.
      console.error(`Chat list fetch failed for trip ${tripId}:`, e.message || e);
    }
  }

  const history = db.prepare(
    "SELECT role, content FROM plan_chat WHERE trip_id = ? AND day_id = ? ORDER BY id DESC LIMIT 8"
  ).all(tripId, dayId).reverse() as { role: string; content: string }[];

  const mapsKey = effectiveGmapsKey();
  const searched: string[] = [];

  const ask = async (searchesUsed: boolean) => {
    const p = dayChatPrompt({
      bundle, day, dayPlaces, history, message,
      candidates: candidates.map((c) => ({ ref: c.ref, name: c.name, address: c.address, via: c.via })),
      canSearch: !!mapsKey,
      searchesUsed,
    });
    return extractJson<any>(await complete(p.system, p.user, cfg, "chat", req.user.id));
  };

  let out = await ask(false);

  // One search round, then it must answer. The model names the query; Google names the places.
  const wanted = mapsKey ? searchQueries(out?.searches) : [];
  if (wanted.length) {
    for (const query of wanted) {
      searched.push(query);
      try {
        const hits = await gplacesSearch(query, mapsKey!);
        addCandidates(
          hits.map((h) => ({
            name: h.name, address: h.address, lat: h.lat, lng: h.lng,
            google_place_id: h.place_id, gmaps_url: "", via: `search "${query}"`,
          })),
          "c"
        );
      } catch (e: any) {
        console.error(`Chat search failed for trip ${tripId} (${query}):`, e.message || e);
      }
    }
    out = await ask(true);
  }

  const reply = String(out?.reply || "").trim() || "(no reply)";
  const proposal = sanitizeProposal(
    out?.proposal,
    candidates,
    new Set((bundle.places as any[]).map((p) => p.id)),
    day
  );

  const ins = db.prepare("INSERT INTO plan_chat (trip_id, day_id, role, content) VALUES (?,?,?,?)");
  ins.run(tripId, dayId, "user", message);
  ins.run(tripId, dayId, "assistant", reply);
  const messages = db.prepare(
    "SELECT id, role, content, created_at FROM plan_chat WHERE trip_id = ? AND day_id = ? ORDER BY id"
  ).all(tripId, dayId);

  // With the day it was asked about: a repeated question gets this same answer, also after the day has changed.
  res.json({ reply, day, proposal, searched, messages });
})));

// ---------- the advisor, one day at a time ----------
// Cached against a hash of the day itself rather than a timestamp, so "is this still about what
// I'm looking at" is a fact instead of an inference.

/** Only the parts of a day that could change the advice — a retitled summary shouldn't invalidate it. */
export function dayFingerprint(day: any, transport: string): string {
  const shape = {
    date: day.date, city: day.city, wake: day.wake_time, transport,
    items: (day.items || []).map((it: any) => [it.time, it.kind, it.title, it.duration_min, it.place_id]),
  };
  return crypto.createHash("sha256").update(JSON.stringify(shape)).digest("hex").slice(0, 32);
}

/** The day, its neighbours and how that city is crossed — everything the day prompt needs. */
function dayContext(tripId: number, dayId: string) {
  const planRow = latestPlan(tripId);
  if (!planRow) throw Object.assign(new Error("This trip has no plan yet"), { status: 400 });
  let doc: any = null;
  try { doc = JSON.parse(planRow.plan_json); } catch { /* handled below */ }
  const days: any[] = doc?.days || [];
  const i = days.findIndex((d) => d.id === dayId);
  if (i < 0) throw Object.assign(new Error("That day is no longer in the plan"), { status: 404 });
  const day = days[i];
  const bundle = getBundle(tripId);
  const leg = (bundle.legs as any[]).find(
    (l) => l.arrive_date && l.depart_date && l.arrive_date <= day.date && day.date <= l.depart_date
  );
  return { bundle, day, before: days[i - 1] ?? null, after: days[i + 1] ?? null, transport: leg?.transport || "" };
}

api.get("/trips/:id/plan/day-advice", wrap((req, res) => {
  const tripId = Number(req.params.id);
  assertTripAccess(req.user.id, tripId);
  const dayId = String(req.query.day_id || "");
  if (!dayId) throw Object.assign(new Error("day_id is required"), { status: 400 });
  const row = db.prepare("SELECT json, content_hash, generated_at FROM day_advice WHERE day_id = ? AND trip_id = ?").get(dayId, tripId) as
    | { json: string; content_hash: string; generated_at: string }
    | undefined;
  if (!row) return void res.json({ advice: null, stale: false, generated_at: null });
  const { day, transport } = dayContext(tripId, dayId);
  res.json({
    advice: JSON.parse(row.json),
    // Kept and shown rather than dropped: yesterday's read on a day you have since nudged is
    // still worth something, as long as it says it is out of date.
    stale: row.content_hash !== dayFingerprint(day, transport),
    generated_at: row.generated_at,
  });
}));

api.post("/trips/:id/plan/day-advice", wrap(async (req, res) => {
  const tripId = Number(req.params.id);
  assertTripWrite(req.user.id, tripId);
  const dayId = String(req.body.day_id || "");
  if (!dayId) throw Object.assign(new Error("day_id is required"), { status: 400 });

  const { bundle, day, before, after, transport } = dayContext(tripId, dayId);
  const hash = dayFingerprint(day, transport);
  const existing = db.prepare("SELECT json, content_hash, generated_at FROM day_advice WHERE day_id = ? AND trip_id = ?").get(dayId, tripId) as
    | { json: string; content_hash: string; generated_at: string }
    | undefined;
  if (existing && existing.content_hash === hash && !req.body.refresh) {
    return void res.json({ advice: JSON.parse(existing.json), stale: false, generated_at: existing.generated_at });
  }

  const p = dayAdvicePrompt({ bundle, day, before, after, transport });
  const raw = await complete(p.system, p.user, loadLlmConfig(req.user), "advisor", req.user.id);
  const out = extractJson<any>(raw);
  const advice = {
    verdict: typeof out?.verdict === "string" ? out.verdict.slice(0, 400) : "",
    load: ["light", "comfortable", "full", "too much"].includes(out?.load) ? out.load : "",
    // The budget is enforced here, not just asked for — a prompt is a request, this is the rule.
    points: (Array.isArray(out?.points) ? out.points : [])
      .filter((pt: any) => pt && typeof pt.message === "string" && pt.message.trim())
      .slice(0, 3)
      .map((pt: any) => ({ type: String(pt.type || "timing"), message: pt.message.trim().slice(0, 400) })),
  };
  db.prepare(
    `INSERT INTO day_advice (day_id, trip_id, json, content_hash, generated_at) VALUES (?,?,?,?,datetime('now'))
     ON CONFLICT(day_id) DO UPDATE SET json = excluded.json, content_hash = excluded.content_hash,
       generated_at = excluded.generated_at WHERE trip_id = excluded.trip_id`
  ).run(dayId, tripId, JSON.stringify(advice), hash);
  // Not kept (undefined) only when another trip's day has this very id: its review stays its own.
  const saved = db.prepare("SELECT generated_at FROM day_advice WHERE day_id = ? AND trip_id = ?").get(dayId, tripId) as
    | { generated_at: string }
    | undefined;
  res.json({ advice, stale: false, generated_at: saved?.generated_at ?? null });
}));

// ---------- per-place insights (one small LLM call, cached forever) ----------
function insightRow(placeId: number) {
  return db.prepare("SELECT json, generated_at FROM place_insights WHERE place_id = ?").get(placeId) as
    | { json: string; generated_at: string }
    | undefined;
}

/** The place plus the leg city it belongs to — both routes below need exactly this. */
function placeWithCity(id: number) {
  const place: any = db.prepare("SELECT * FROM places WHERE id = ?").get(id);
  if (!place) throw Object.assign(new Error("Place not found"), { status: 404 });
  const leg: any = place.leg_id
    ? db.prepare("SELECT city, country FROM legs WHERE id = ?").get(place.leg_id)
    : null;
  return { place, city: leg?.city || "", country: leg?.country || "" };
}

api.get("/places/:id/insight", wrap((req, res) => {
  const { place } = placeWithCity(Number(req.params.id));
  assertTripAccess(req.user.id, place.trip_id);
  const row = insightRow(place.id);
  res.json(row ? { insight: tidy(JSON.parse(row.json)), generated_at: row.generated_at } : { insight: null, generated_at: null });
}));

// Synchronous, unlike plan generation: one place is a short prompt and a short answer, so the
// request returns in seconds and doesn't need the whole background-job machinery.
api.post("/places/:id/insight", wrap(async (req, res) => {
  const { place, city, country } = placeWithCity(Number(req.params.id));
  assertTripWrite(req.user.id, place.trip_id);
  const existing = insightRow(place.id);
  if (existing && !req.body?.refresh) {
    return void res.json({ insight: tidy(JSON.parse(existing.json)), generated_at: existing.generated_at });
  }
  const p = insightPrompt(place, city, country);
  const raw = await complete(p.system, p.user, loadLlmConfig(req.user), "insight", req.user.id);
  const insight = tidy(extractJson(raw));
  db.prepare(
    `INSERT INTO place_insights (place_id, json, generated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(place_id) DO UPDATE SET json = excluded.json, generated_at = excluded.generated_at`
  ).run(place.id, JSON.stringify(insight));
  res.json({ insight, generated_at: insightRow(place.id)!.generated_at });
}));

// Current/most recent job for a trip — lets a freshly loaded page recover job state without SSE.
api.get("/trips/:id/plan-job", wrap((req, res) => {
  assertTripAccess(req.user.id, Number(req.params.id));
  res.json(latestJob(Number(req.params.id)));
}));

// Server-Sent Events: pushes plan_jobs updates for one trip as they happen. Sends the current job
// state immediately on connect so a client never has to guess whether it missed something.
api.get("/trips/:id/events", (req: any, res) => {
  const tripId = Number(req.params.id);
  try {
    assertTripAccess(req.user.id, tripId);
  } catch (e: any) {
    return void res.status(e.status || 500).json({ error: e.message || String(e) });
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform", // no-transform: or compress.ts holds the events back
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // hint reverse proxies (nginx et al.) not to buffer this stream
  });
  (res as any).flushHeaders?.();

  const send = (event: "job" | "plan", data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send("job", latestJob(tripId));
  send("plan", planMark(tripId));

  if (!tripListeners.has(tripId)) tripListeners.set(tripId, new Set());
  tripListeners.get(tripId)!.add(send);
  const heartbeat = setInterval(() => res.write(":ping\n\n"), 25000);
  req.on("close", () => {
    clearInterval(heartbeat);
    tripListeners.get(tripId)?.delete(send);
  });
});

// ---------- conversation import ----------

/**
 * The tag the TripPlanner agent skill (skills/tripplanner) puts on the trip it writes. A block
 * carrying it is read as-is: an agent-planned trip lands in one paste, exactly as written, with no
 * LLM key needed and no second model re-reading (and possibly re-imagining) it. Anything else still
 * goes through the LLM extractor. The format is documented in
 * skills/tripplanner/references/tripplanner-export.md: keep the two in step.
 */
const DIRECT_IMPORT_FORMAT = "tripplanner-import/v1";

function directImport(text: string): any | null {
  const at = text.indexOf(DIRECT_IMPORT_FORMAT);
  if (at === -1) return null;
  // A pasted chat can hold other code blocks, so take the one carrying the tag. Unfenced, start
  // from the brace that opens the object the tag sits in (the skill writes "format" first).
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  const candidate = fenced.find((b) => b.includes(DIRECT_IMPORT_FORMAT)) ?? text.slice(Math.max(0, text.lastIndexOf("{", at)));
  try {
    const t = extractJson<any>(candidate);
    return t && typeof t === "object" && !Array.isArray(t) && t.format === DIRECT_IMPORT_FORMAT ? t : null;
  } catch {
    return null;
  }
}

// Both import paths feed these: a model's JSON is no more trustworthy than a pasted block, and
// either can hand over "120" for a number or "Sight" for a category.
const str = (v: unknown): string =>
  typeof v === "string" ? v.trim()
    : typeof v === "number" && Number.isFinite(v) ? String(v) // a booking reference, a street number
    : Array.isArray(v) ? v.map(str).filter(Boolean).join("\n") // notes written as a list of sentences
    : "";
/** A real calendar day, also when a time follows it ("2026-12-01T09:30"). */
const isoOrNull = (v: unknown) => {
  const day = str(v).replace(/[T ].*$/, "");
  return isIsoDate(day) ? day : null;
};
const numOrNull = (v: unknown) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => {
  const s = typeof v === "string" ? v.trim().toLowerCase() : v;
  return allowed.includes(s as T) ? (s as T) : fallback;
};
const minutes = (v: unknown, fallback: number) => {
  const n = numOrNull(v);
  return n != null && n > 0 ? Math.min(Math.round(n), 24 * 60) : fallback;
};
// "eur" and "Euro" are EUR, but "yen" isn't YEN: only a code that exists counts, and NIS, as it's written
// in Israel.
const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));
const currencyCode = (v: unknown) => {
  const code = str(v).slice(0, 3).toUpperCase();
  return code === "NIS" ? "ILS" : CURRENCIES.has(code) ? code : "";
};
const latitude = (v: unknown) => {
  const n = numOrNull(v);
  return n != null && Math.abs(n) <= 90 ? n : null;
};
// A map panned across the date line reports 183 for -177: the same spot, one turn on.
const longitude = (v: unknown) => {
  const n = numOrNull(v);
  return n == null || Math.abs(n) > 540 ? null : n > 180 ? n - 360 : n < -180 ? n + 360 : n;
};
/**
 * A location is both halves or none: half a pair, or one that can't be read, is "not known", which
 * the app shows as no pin. 0,0 (open sea) is how an export writes a pin without a location.
 */
function coords(lat: unknown, lng: unknown): [number, number] | [null, null] {
  const a = latitude(lat);
  const b = longitude(lng);
  return a == null || b == null || (a === 0 && b === 0) ? [null, null] : [a, b];
}
function located<T extends { lat: unknown; lng: unknown }>(row: T) {
  const [lat, lng] = coords(row.lat, row.lng);
  return { ...row, lat, lng };
}

const isRow = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
/** A list's rows. Plain text in it ("Book flights") is a row with only its main field; the rest that isn't a row is left out. */
const rowsOf = (v: unknown, main: string): Record<string, any>[] =>
  (Array.isArray(v) ? v : []).map((r) => (typeof r === "string" ? { [main]: r } : r)).filter(isRow);

/**
 * An AI's plan, trip review or place background in the shape the pages read. A model is asked for
 * an exact shape and nearly always keeps to it. The time it didn't (a warning as a sentence instead
 * of a list, a null day), the answer was stored as it came and the page crashed for everyone on the
 * trip. So: lists are lists of what they should hold, and every other field is a single value (a new
 * field that isn't has to be named here). What the app itself saves comes through unchanged, byte
 * for byte: PlanTab tells its own save from somebody else's by comparing the text.
 */
const ROW_LISTS = new Set(["days", "items", "pacing_alerts", "drop_suggestions", "day_notes"]);
const TEXT_LISTS = new Set(["warnings", "tips"]);
function tidy(v: unknown): Record<string, any> {
  if (!isRow(v)) return {};
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [
    k,
    ROW_LISTS.has(k) ? (Array.isArray(x) ? x : []).filter(isRow).map(tidy)
      : TEXT_LISTS.has(k) ? (Array.isArray(x) ? x : [x]).map(str).filter(Boolean)
      : k === "unscheduled_place_ids" ? (Array.isArray(x) ? x : [])
      : k === "date" ? isoOrNull(x) ?? str(x) // a trip without dates gets "Day 1", "Day 2"
      : k === "time" ? hhmm(x) || str(x)
      : k === "duration_min" && x != null ? numOrNull(x) ?? 60
      : k === "place_id" ? numOrNull(x)
      : typeof x === "object" && x ? str(x) : x,
  ]));
}

/** The trip's plan as the pages can read it: rows saved before `tidy` may still hold an odd answer. */
function latestPlan(tripId: number): any {
  const row: any = db.prepare("SELECT * FROM plans WHERE trip_id = ? ORDER BY id DESC LIMIT 1").get(tripId);
  if (!row) return null;
  const read = (json: string, plan = false) => {
    try {
      const doc = tidy(JSON.parse(json));
      // Generated and imported plans used to be stored without day ids until their first edit by
      // hand. Their days get the same ones on every read, made of the row and the day's place in it.
      return JSON.stringify(plan ? withDayIds({ ...doc, days: doc.days ?? [] }, false, (i) => `p${row.id}-${i}`) : doc);
    } catch {
      return json;
    }
  };
  return { ...row, plan_json: read(row.plan_json, true), advisor_json: row.advisor_json && read(row.advisor_json) };
}
const TRIP_TYPES = ["oneway", "round", "multicity"] as const;

const PLACE_CATEGORIES = ["sight", "attractions", "landmarks", "food", "nature", "shopping", "nightlife", "other"] as const;
const PRIORITIES = ["must", "want", "maybe"] as const;
const TODO_CATEGORIES = ["general", "booking", "documents", "packing", "money"] as const;
const BOOKING_KINDS = ["flight", "stay", "train", "bus", "ferry", "car", "activity", "other"] as const;
const TRANSPORTS = ["", "transit", "car", "walk", "taxi", "mixed"] as const;
const ITEM_KINDS = ["visit", "meal", "transit", "rest", "checkin", "checkout", "flight", "other"] as const;

// One row of an import, whoever wrote it. The preview, the import it leads to and a pasted
// conversation all use these, so what the preview shows is exactly what gets stored. A value that
// can't be read is left blank rather than failing the whole import over one field.
const tripFields = (t: any) => {
  // Like a booking's price below: 5000 in "€" isn't taken for 5000 of whatever the trip's currency is.
  const currency = currencyCode(t?.currency);
  return {
    name: str(t?.name), trip_type: oneOf(t?.trip_type, ["", ...TRIP_TYPES], ""),
    start_date: isoOrNull(t?.start_date), end_date: isoOrNull(t?.end_date),
    home_city: str(t?.home_city), budget: currency || !str(t?.currency) ? numOrNull(t?.budget) : null, currency,
  };
};
/** The trip's notes, with the budget as it was written if tripFields couldn't read it. */
const tripNotes = (notes: unknown, t: any) => [str(notes), tripFields(t).budget == null && str(t?.budget)
  ? `Budget: ${str(t.budget)} ${currencyCode(t.currency) ? "" : str(t.currency)}`.trim() : ""].filter(Boolean).join("\n");
const legRow = (l: any, unnamed: string) => ({
  ...located({ lat: l.lat, lng: l.lng }), city: str(l.city) || unnamed, country: str(l.country),
  airport: str(l.airport).toUpperCase().slice(0, 3), transport: oneOf(l.transport, TRANSPORTS, ""),
  arrive_date: isoOrNull(l.arrive_date), arrive_time: hhmm(l.arrive_time),
  depart_date: isoOrNull(l.depart_date), depart_time: hhmm(l.depart_time),
});
const placeRow = (p: any) => ({
  ...located({ lat: p.lat, lng: p.lng }), name: str(p.name) || "Unnamed", city: str(p.city),
  category: oneOf(p.category, PLACE_CATEGORIES, "sight"), priority: oneOf(p.priority, PRIORITIES, "want"),
  duration_min: minutes(p.duration_min, 90), notes: str(p.notes),
});
const todoRow = (t: any) => ({
  text: str(t.text) || "?", category: oneOf(t.category, TODO_CATEGORIES, "general"), due_date: isoOrNull(t.due_date),
});
const bookingRow = (b: any) => {
  // An amount that can't be read ("€120", or 120 in "€") isn't guessed at, and isn't lost either: it
  // goes in the notes as written. Kept with the trip's own currency, it would be a wrong price.
  const currency = currencyCode(b.currency);
  const written = [b.cost, b.currency].map(str).filter(Boolean).join(" ");
  const cost = currency || !str(b.currency) ? numOrNull(b.cost) : null;
  return {
    kind: oneOf(b.kind, BOOKING_KINDS, "other"), title: str(b.title) || "?", city: str(b.city), ref: str(b.ref),
    date: isoOrNull(b.date), end_date: isoOrNull(b.end_date), cost, currency,
    notes: [str(b.notes), cost == null && str(b.cost) ? `Cost: ${written}` : ""].filter(Boolean).join("\n"),
  };
};

/**
 * The day-by-day plan from a direct import, in the shape PlanTab reads. Visits name their place by
 * the name used in the same block; that's resolved to the id it was just given, and a name that
 * matches nothing simply stays unlinked rather than conjuring a place.
 */
function importedPlan(plan: any, placeIdByName: Map<string, number>): { days: any[]; [field: string]: unknown } | null {
  if (!plan || !Array.isArray(plan.days)) return null;
  const days = plan.days
    .filter((d: any) => isoOrNull(d?.date))
    .map((d: any) => ({
      date: isoOrNull(d.date),
      city: str(d.city),
      wake_time: hhmm(d.wake_time) || "08:00",
      ...(hhmm(d.alarm_time) ? { alarm_time: hhmm(d.alarm_time) } : {}),
      ...(str(d.alarm_reason) ? { alarm_reason: str(d.alarm_reason) } : {}),
      summary: str(d.summary),
      items: rowsOf(d.items, "title").map((it) => ({
        time: hhmm(it.time) || str(it.time) || "09:00",
        kind: oneOf(it.kind, ITEM_KINDS, "other"),
        title: str(it.title) || "Untitled",
        place_id: str(it.place) ? placeIdByName.get(str(it.place).toLowerCase()) ?? null : null,
        duration_min: minutes(it.duration_min, 60),
        details: str(it.details),
        tip: str(it.tip),
        note: str(it.note),
      })),
      warnings: (Array.isArray(d.warnings) ? d.warnings : []).map(str).filter(Boolean),
    }));
  return days.length ? { days, unscheduled_place_ids: [], notes: str(plan.notes) } : null;
}

api.post("/import/conversation", wrap(once(async (req, res) => {
  const text: string = req.body.text || "";
  if (text.trim().length < 50) {
    throw Object.assign(new Error("Paste the full conversation text (got almost nothing)"), { status: 400 });
  }
  const direct = directImport(text);
  let t: any = direct;
  if (!t) {
    const p = importPrompt(text.slice(0, 300_000));
    const cfg = loadLlmConfig(req.user);
    const raw = await complete(p.system, p.user, cfg, "import", req.user.id);
    t = extractJson<any>(raw);
  }
  const roomId = roomForNew(req.user.id, req.body.room_id);

  const trip = tripFields(t);
  const tx = db.transaction(() => {
    const r = db.prepare(
      `INSERT INTO trips (name, trip_type, start_date, end_date, home_city, home_airport, budget, currency, notes, room_id)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run(
      trip.name || "Imported trip", trip.trip_type || "round", trip.start_date, trip.end_date,
      trip.home_city, str(t.home_airport).toUpperCase().slice(0, 3), trip.budget, trip.currency || "USD",
      tripNotes(t.notes, t), roomId
    );
    const tripId = Number(r.lastInsertRowid);
    const legIdByCity = new Map<string, number>();
    rowsOf(t.legs, "city").map((l, i) => legRow(l, `Leg ${i + 1}`)).forEach((l, i) => {
      const lr = db.prepare(
        `INSERT INTO legs (trip_id, seq, city, country, arrive_date, arrive_time, depart_date, depart_time, lat, lng, airport, transport)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        tripId, i, l.city, l.country, l.arrive_date, l.arrive_time, l.depart_date, l.depart_time,
        l.lat, l.lng, l.airport, l.transport
      );
      legIdByCity.set(norm(l.city), Number(lr.lastInsertRowid));
    });
    const placeIdByName = new Map<string, number>();
    for (const pl of rowsOf(t.places, "name").map(placeRow)) {
      const pr = db.prepare(
        `INSERT INTO places (trip_id, leg_id, name, category, lat, lng, duration_min, priority, notes, source) VALUES (?,?,?,?,?,?,?,?,?,'ai')`
      ).run(
        tripId, legIdByCity.get(norm(pl.city)) ?? null, pl.name, pl.category, pl.lat, pl.lng, pl.duration_min,
        pl.priority, pl.notes
      );
      placeIdByName.set(pl.name.toLowerCase(), Number(pr.lastInsertRowid));
    }
    for (const td of rowsOf(t.todos, "text").map(todoRow)) {
      db.prepare(`INSERT INTO todos (trip_id, text, category, due_date, source) VALUES (?,?,?,?,'ai')`)
        .run(tripId, td.text, td.category, td.due_date);
    }
    // In "€" throughout, a price without a currency of its own is in "€" too, not in dollars.
    const unread = trip.currency ? "" : str(t.currency);
    for (const bk of rowsOf(t.bookings, "title").map((b) => bookingRow({ ...b, currency: str(b.currency) || unread }))) {
      db.prepare(
        `INSERT INTO bookings (trip_id, leg_id, kind, title, date, end_date, cost, currency, ref, notes, source)
         VALUES (?,?,?,?,?,?,?,?,?,?,'ai')`
      ).run(
        tripId, legIdByCity.get(norm(bk.city)) ?? null, bk.kind, bk.title, bk.date, bk.end_date, bk.cost,
        bk.currency || trip.currency || "USD", bk.ref, bk.notes
      );
    }
    // Only a direct import can carry a plan: the LLM extractor proposes trip data, never a schedule.
    const plan = direct ? importedPlan(direct.plan, placeIdByName) : null;
    if (plan) {
      const { plan_version } = db.prepare("SELECT plan_version FROM trips WHERE id = ?").get(tripId) as { plan_version: number };
      db.prepare(
        `INSERT INTO plans (trip_id, plan_version, plan_json, mode, edited_at) VALUES (?,?,?,'manual',datetime('now'))`
      ).run(tripId, plan_version, JSON.stringify(withDayIds(plan, true)));
      db.prepare("UPDATE trips SET stage = 'planned' WHERE id = ?").run(tripId);
    }
    return tripId;
  });
  const tripId = tx();
  res.json({ trip_id: tripId, direct: !!direct });
}, still("trips", "trip_id"))));

// ---------- adding to a trip that already exists, in prose ----------
// Two steps on purpose. The LLM call only ever *proposes* — it reads the trip, works out what the
// text adds that isn't there yet, and hands back a list. Applying it is a second, plain request
// carrying exactly what the user ticked, so nothing lands in a trip without being seen first.

const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();

/** Trip fields an import may fill in. It fills blanks — it never corrects what you chose. */
const TRIP_FILLABLE = ["name", "trip_type", "start_date", "end_date", "home_city", "budget", "currency"] as const;

/**
 * Whether a trip field still holds nothing the user actually chose. Three of these arrive with a
 * value the schema (or the New-trip prompt) put there, not the traveller: a trip called "Imported
 * trip", priced in USD and typed "round" has answered none of those questions. Treating them as
 * set would mean a Portugal trip could never be offered EUR — the proposal would list it and then
 * silently drop it, which is worse than not offering it at all.
 */
function isUnsetTripField(field: string, trip: any): boolean {
  const value = trip[field];
  if (value === null || value === undefined || value === "") return true;
  if (field === "name") return /^(imported trip|new trip)$/i.test(String(value).trim());
  if (field === "currency") return String(value).toUpperCase() === "USD" && !Number(trip.budget); // $3000 isn't 3000 in euros
  if (field === "trip_type") return String(value) === "round";
  if (field === "budget") return Number(value) === 0;
  return false;
}

api.post("/trips/:id/import/preview", wrap(async (req, res) => {
  const tripId = Number(req.params.id);
  assertTripWrite(req.user.id, tripId);
  const text: string = req.body.text || "";
  if (text.trim().length < 15) {
    throw Object.assign(new Error("Tell it a bit more than that — a sentence or two at least."), { status: 400 });
  }
  const b = getBundle(tripId);
  const p = mergePrompt(b, text.slice(0, 300_000));
  const raw = await complete(p.system, p.user, loadLlmConfig(req.user), "import", req.user.id);
  const out = extractJson<any>(raw);

  // The model is told not to repeat what's already there; this is the check that it didn't.
  // Anything already present comes back flagged rather than filtered, so the user sees the
  // whole of what was understood and decides.
  const legByCity = new Map((b.legs as any[]).map((l) => [norm(l.city), l]));
  const placeNames = new Set((b.places as any[]).map((p2) => norm(p2.name)));
  const todoTexts = new Set((db.prepare("SELECT text FROM todos WHERE trip_id = ?").all(tripId) as any[]).map((t) => norm(t.text)));
  const bookingKeys = new Set((b.bookings as any[]).map((bk) => `${norm(bk.title)}|${bk.date || ""}`));

  const legs = rowsOf(out?.legs, "city").map((l) => legRow(l, "New city")).map((l) => {
    const match = legByCity.get(norm(l.city));
    return { ...l, exists: !!match, leg_id: match?.id ?? null };
  });
  const places = rowsOf(out?.places, "name").map((p2) => {
    const place = placeRow(p2);
    return { ...place, existing_leg_id: numOrNull(p2.existing_leg_id), exists: placeNames.has(norm(place.name)) };
  });
  const todos = rowsOf(out?.todos, "text").map(todoRow).map((t) => ({ ...t, exists: todoTexts.has(norm(t.text)) }));
  // The currency the text's amounts are in, when they'd be stored in another one: the trip's own, or
  // dollars for one that can't be read ("€").
  const trip: any = b.trip;
  const own = isUnsetTripField("currency", trip) ? "" : trip.currency;
  const theirs = currencyCode(out?.trip?.currency) || str(out?.trip?.currency);
  const other = theirs !== own && (own || !currencyCode(theirs)) ? theirs : "";
  const bookings = rowsOf(out?.bookings, "title").map((bk) => bookingRow({ ...bk, currency: str(bk.currency) || other }))
    .map((bk) => ({ ...bk, exists: bookingKeys.has(`${norm(bk.title)}|${bk.date || ""}`) }));

  // Trip-level values are only ever offered for fields the trip hasn't got yet — filling blanks,
  // never correcting the user. Enforced again on apply, so a stale preview can't overwrite either.
  // 5000 EUR is no budget for a trip that counts in ILS: like one that can't be read, it goes in the notes.
  const said = other && str(out.trip.budget) ? { ...out.trip, currency: "", budget: `${str(out.trip.budget)} ${other}` } : out?.trip;
  const offered = tripFields(said);
  const blanks: Record<string, any> = {};
  for (const f of TRIP_FILLABLE) {
    const v = offered[f];
    if (v === null || v === "") continue;
    if (isUnsetTripField(f, trip)) blanks[f] = v;
  }

  res.json({
    summary: str(out?.summary),
    trip: blanks,
    legs, places, todos, bookings,
    notes: tripNotes(out?.notes, said),
  });
}));

api.post("/trips/:id/import/apply", wrap(once((req, res) => {
  const tripId = Number(req.params.id);
  assertTripWrite(req.user.id, tripId);
  const body = req.body || {};
  const trip: any = db.prepare("SELECT * FROM trips WHERE id = ?").get(tripId);
  if (!trip) throw Object.assign(new Error("Trip not found"), { status: 404 });

  const added = { legs: 0, places: 0, todos: 0, bookings: 0 };
  const rows: Row[] = [];

  const tx = db.transaction(() => {
    const cols: string[] = [];
    const vals: any[] = [];
    const fill = tripFields(body.trip);
    for (const f of TRIP_FILLABLE) {
      const v = fill[f];
      if (v === null || v === "") continue;
      // Same rule as the preview, re-checked against the trip as it is right now — a preview
      // left open while the trip was edited elsewhere must not overwrite the newer value.
      if (!isUnsetTripField(f, trip)) continue;
      cols.push(f);
      vals.push(v);
    }
    if (cols.length) {
      db.prepare(`UPDATE trips SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...vals, tripId);
    }
    const currency = (cols.includes("currency") && fill.currency) || trip.currency || "USD";
    if (str(body.notes)) {
      const merged = [trip.notes, str(body.notes)].filter(Boolean).join("\n\n");
      db.prepare("UPDATE trips SET notes = ? WHERE id = ?").run(merged, tripId);
    }

    // Legs first: places and bookings below resolve their city against the finished set, so a
    // place can attach to a city that only exists because this same apply just created it.
    let seq = (db.prepare("SELECT COALESCE(MAX(seq), -1) AS m FROM legs WHERE trip_id = ?").get(tripId) as { m: number }).m;
    for (const l of rowsOf(body.legs, "city").map((l) => legRow(l, "New city"))) {
      rows.push(["legs", db.prepare(
        `INSERT INTO legs (trip_id, seq, city, country, arrive_date, arrive_time, depart_date, depart_time, lat, lng)
         VALUES (?,?,?,?,?,?,?,?,?,?)`
      ).run(
        tripId, ++seq, l.city, l.country, l.arrive_date, l.arrive_time, l.depart_date, l.depart_time, l.lat, l.lng
      ).lastInsertRowid]);
      added.legs++;
    }
    const legIdByCity = new Map(
      (db.prepare("SELECT id, city FROM legs WHERE trip_id = ?").all(tripId) as any[]).map((l) => [norm(l.city), l.id])
    );
    // A city id the model made up fails the whole import, and one from another trip hides the place
    // from the Places list: only this trip's own ids count, otherwise the city's name decides.
    const ownLegs = new Set(legIdByCity.values());

    for (const raw of rowsOf(body.places, "name")) {
      const p = placeRow(raw);
      const legId = [raw.leg_id, raw.existing_leg_id].map(numOrNull).find((id) => ownLegs.has(id));
      rows.push(["places", db.prepare(
        `INSERT INTO places (trip_id, leg_id, name, category, lat, lng, duration_min, priority, notes, source)
         VALUES (?,?,?,?,?,?,?,?,?,'ai')`
      ).run(
        tripId, legId ?? legIdByCity.get(norm(p.city)) ?? null, p.name, p.category, p.lat, p.lng, p.duration_min,
        p.priority, p.notes
      ).lastInsertRowid]);
      added.places++;
    }
    for (const t of rowsOf(body.todos, "text").map(todoRow)) {
      rows.push(["todos", db.prepare(`INSERT INTO todos (trip_id, text, category, due_date, source) VALUES (?,?,?,?,'ai')`)
        .run(tripId, t.text, t.category, t.due_date).lastInsertRowid]);
      added.todos++;
    }
    for (const bk of rowsOf(body.bookings, "title").map(bookingRow)) {
      rows.push(["bookings", db.prepare(
        `INSERT INTO bookings (trip_id, leg_id, kind, title, ref, date, end_date, cost, currency, notes, source)
         VALUES (?,?,?,?,?,?,?,?,?,?,'ai')`
      ).run(
        tripId, legIdByCity.get(norm(bk.city)) ?? null, bk.kind, bk.title, bk.ref, bk.date, bk.end_date, bk.cost,
        bk.currency || currency, bk.notes
      ).lastInsertRowid]);
      added.bookings++;
    }
    return cols.length > 0 || !!str(body.notes);
  });
  const changed = tx();
  // The planner never hears of a to-do: one alone leaves the plan up to date, as it does on its own page.
  if (changed || added.legs || added.places || added.bookings) bumpPlanVersion(tripId);
  res.json({ added, rows });
}, anyStill)));

// ---------- Google Places (English search + photos) ----------
// The Maps key can come from Settings (DB) or the GOOGLE_MAPS_API_KEY env var (docker-compose).
function effectiveGmapsKey(): string | null {
  return getSetting("google_maps_api_key") || process.env.GOOGLE_MAPS_API_KEY || null;
}

function gmapsKey(): string {
  const key = effectiveGmapsKey();
  if (!key) throw Object.assign(new Error("No Google Maps API key configured (Settings or GOOGLE_MAPS_API_KEY env var)"), { status: 400 });
  return key;
}

type GPlace = {
  place_id: string; name: string; address: string;
  lat: number | null; lng: number | null; photo_ref: string;
};

async function gplacesSearch(query: string, key: string): Promise<GPlace[]> {
  const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Goog-Api-Key": key,
      "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress,places.location,places.photos",
    },
    body: JSON.stringify({ textQuery: query, languageCode: "en", maxResultCount: 5 }),
  });
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error(`Google Places error (${res.status}): ${text.slice(0, 300)}`), { status: 502 });
  const data: any = JSON.parse(text);
  return (data.places || []).map((p: any) => located({
    place_id: p.id,
    name: p.displayName?.text || "",
    address: p.formattedAddress || "",
    lat: p.location?.latitude,
    lng: p.location?.longitude,
    photo_ref: p.photos?.[0]?.name || "",
  }));
}

api.get("/gplaces/search", wrap(async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) throw Object.assign(new Error("q is required"), { status: 400 });
  res.json(await gplacesSearch(q, gmapsKey()));
}));

api.get("/places/:id/photo", wrap(async (req, res) => {
  const p: any = db.prepare("SELECT * FROM places WHERE id = ?").get(Number(req.params.id));
  if (!p) throw Object.assign(new Error("Place not found"), { status: 404 });
  assertTripAccess(req.user.id, p.trip_id);
  if (!p.photo_ref) throw Object.assign(new Error("No photo for this place"), { status: 404 });

  const cached = findCachedPhoto(p.photo_ref);
  if (cached) {
    res.set("content-type", mimeForPath(cached));
    res.set("cache-control", "public, max-age=31536000, immutable");
    return void res.send(fs.readFileSync(cached));
  }

  const r = await fetch(
    `https://places.googleapis.com/v1/${p.photo_ref}/media?maxWidthPx=640&key=${encodeURIComponent(gmapsKey())}`
  );
  if (!r.ok) throw Object.assign(new Error(`Photo fetch failed (${r.status})`), { status: 502 });
  const contentType = r.headers.get("content-type") || "image/jpeg";
  const buf = Buffer.from(await r.arrayBuffer());
  fs.writeFileSync(photoWritePath(p.photo_ref, contentType), buf);

  res.set("content-type", contentType);
  res.set("cache-control", "public, max-age=31536000, immutable");
  res.send(buf);
}));

// Look up photos (and missing coordinates) for every place that doesn't have one yet.
api.post("/trips/:id/fetch-photos", wrap(async (req, res) => {
  assertTripWrite(req.user.id, Number(req.params.id));
  const key = gmapsKey();
  const b = getBundle(Number(req.params.id));
  const legCity = new Map(b.legs.map((l: any) => [l.id, l.city]));
  let updated = 0;
  for (const p of b.places as any[]) {
    if (p.photo_ref) continue;
    const city = legCity.get(p.leg_id) || "";
    try {
      const results = await gplacesSearch(city ? `${p.name}, ${city}` : p.name, key);
      const hit = results[0];
      if (!hit) continue;
      db.prepare("UPDATE places SET google_place_id = ?, photo_ref = ? WHERE id = ?").run(hit.place_id, hit.photo_ref, p.id);
      // Both halves or neither: one of each is a point that neither source meant. Read again, not
      // from `b`, because somebody may have pinned the place while the search was out.
      const at: any = db.prepare("SELECT lat, lng FROM places WHERE id = ?").get(p.id);
      if (at && located(at).lat == null && hit.lat != null) {
        db.prepare("UPDATE places SET lat = ?, lng = ? WHERE id = ?").run(hit.lat, hit.lng, p.id);
      }
      updated++;
    } catch {
      /* skip places Google can't find */
    }
  }
  res.json({ updated });
}));

// ---------- Import from a Google Maps "Saved" list (via Google Takeout export) ----------
// Google has no live API for a user's starred/saved-places lists — the only way out is a
// manual Takeout export (takeout.google.com → "Saved" → download → open the list's .json file
// under Takeout/Saved/). Each list exports as a GeoJSON-ish FeatureCollection; we parse it
// defensively since the exact shape has drifted across Takeout versions.
type ImportCandidate = {
  name: string; address: string; lat: number | null; lng: number | null; gmaps_url: string;
  /** Only the share-link route supplies this — Takeout exports don't carry the pin's own note. */
  note?: string;
};

function parseTakeoutSavedPlaces(raw: any): { items: ImportCandidate[]; skipped: number } {
  const features = Array.isArray(raw?.features) ? raw.features : [];
  const items: ImportCandidate[] = [];
  let skipped = 0;
  for (const f of features) {
    const props = f?.properties || {};
    const loc = props.location || {};
    const name: string = loc.name || loc.address || props.google_maps_url || "";
    if (!name) { skipped++; continue; }
    const at = f?.geometry?.coordinates; // [lng, lat]
    items.push(located({ name, address: loc.address || "", lat: at?.[1], lng: at?.[0], gmaps_url: props.google_maps_url || "" }));
  }
  return { items, skipped };
}

api.post(`/trips/:id/places/import-preview`, wrap((req, res) => {
  const tripId = Number(req.params.id);
  assertTripAccess(req.user.id, tripId);
  let raw: any;
  try {
    raw = typeof req.body.data === "string" ? JSON.parse(req.body.data) : req.body.data;
  } catch {
    throw Object.assign(new Error("That doesn't look like valid JSON — export the list from Google Takeout and upload the .json file as-is."), { status: 400 });
  }
  const { items, skipped } = parseTakeoutSavedPlaces(raw);
  if (items.length === 0) throw Object.assign(new Error("No places found in that file — make sure it's a Takeout \"Saved\" list export."), { status: 400 });
  const existing = new Set(
    db.prepare("SELECT name FROM places WHERE trip_id = ?").all(tripId).map((p: any) => String(p.name).trim().toLowerCase())
  );
  res.json({
    items: items.map((it) => ({ ...it, exists: existing.has(it.name.trim().toLowerCase()) })),
    skipped,
  });
}));

// Same preview, from a shared-list link instead of a Takeout file. Both hand the identical
// candidate shape to /places/import, so there is only ever one path that writes.
api.post(`/trips/:id/places/import-link`, wrap(async (req, res) => {
  const tripId = Number(req.params.id);
  assertTripWrite(req.user.id, tripId);
  const url = String(req.body.url || "").trim();
  if (!url) throw Object.assign(new Error("Paste the share link for the list"), { status: 400 });

  const { listName, items, skipped } = await fetchSharedList(url);
  if (items.length === 0) {
    throw Object.assign(new Error("That list has no places in it."), { status: 400 });
  }
  const existing = new Set(
    db.prepare("SELECT name FROM places WHERE trip_id = ?").all(tripId).map((p: any) => String(p.name).trim().toLowerCase())
  );
  res.json({
    list_name: listName,
    items: items.map((it) => ({ ...it, exists: existing.has(it.name.trim().toLowerCase()) })),
    skipped,
  });
}));

// ---------- tagging places with the city they belong to ----------
// A place's leg is what decides which day-range it can be scheduled in, so an untagged place is
// one the planner can't place. Coordinates are the only signal that doesn't need the user: the
// nearest located city wins. It's straight-line distance and it says so — a suggestion made in
// one click and corrected on the card, not a guess presented as fact.
type LegPoint = { id: number; lat: number | null; lng: number | null };

function nearestLegId(legs: LegPoint[], lat: number | null, lng: number | null): number | null {
  if (lat == null || lng == null) return null;
  let best: { id: number; d: number } | null = null;
  for (const l of legs) {
    if (l.lat == null || l.lng == null) continue;
    const d = (l.lat - lat) ** 2 + (l.lng - lng) ** 2;
    if (!best || d < best.d) best = { id: l.id, d };
  }
  return best?.id ?? null;
}

api.post(`/trips/:id/places/assign-legs`, wrap((req, res) => {
  const tripId = Number(req.params.id);
  assertTripWrite(req.user.id, tripId);
  const legs = (db.prepare("SELECT id, lat, lng FROM legs WHERE trip_id = ?").all(tripId) as LegPoint[]).map(located);

  // Default target is everything not tagged yet — the case that actually hurts after an import.
  const ids: number[] = Array.isArray(req.body.place_ids) ? req.body.place_ids.map(Number) : [];
  const targets = ((ids.length
    ? db.prepare(
        `SELECT id, lat, lng FROM places WHERE trip_id = ? AND id IN (${ids.map(() => "?").join(",")})`
      ).all(tripId, ...ids)
    : db.prepare("SELECT id, lat, lng FROM places WHERE trip_id = ? AND leg_id IS NULL").all(tripId)) as
    { id: number; lat: number | null; lng: number | null }[]).map(located);

  const auto = req.body.mode === "auto";
  const explicit = req.body.leg_id === null || req.body.leg_id === undefined ? null : Number(req.body.leg_id);
  if (!auto && explicit !== null && !legs.some((l) => l.id === explicit)) {
    throw Object.assign(new Error("That city isn't part of this trip"), { status: 400 });
  }

  const update = db.prepare("UPDATE places SET leg_id = ? WHERE id = ?");
  let assigned = 0;
  let skipped = 0;
  db.transaction(() => {
    for (const p of targets) {
      const legId = auto ? nearestLegId(legs, p.lat, p.lng) : explicit;
      // In auto mode a place with no coordinates (or a trip with no located cities) is left
      // alone rather than dumped into whichever city happens to be first.
      if (auto && legId == null) { skipped++; continue; }
      update.run(legId, p.id);
      assigned++;
    }
  })();
  if (assigned) bumpPlanVersion(tripId);
  res.json({ assigned, skipped, located_legs: legs.filter((l) => l.lat != null && l.lng != null).length });
}));

api.post(`/trips/:id/places/import`, wrap(once((req, res) => {
  const tripId = Number(req.params.id);
  assertTripWrite(req.user.id, tripId);
  const items: ImportCandidate[] = rowsOf(req.body.items, "name").map((it) => ({
    ...located({ lat: it.lat, lng: it.lng }), name: str(it.name) || "Unnamed", address: str(it.address),
    note: typeof it.note === "string" ? it.note : undefined, gmaps_url: str(it.gmaps_url),
  }));
  const category = typeof req.body.category === "string" ? req.body.category : "other";
  if (items.length === 0) throw Object.assign(new Error("No places selected"), { status: 400 });

  // An import used to land everything untagged, which is the worst possible starting point for a
  // 97-place list. "auto" tags each one with its nearest located city as it goes; an explicit id
  // puts the whole batch in one city; null keeps the old behaviour.
  const legs = (db.prepare("SELECT id, lat, lng FROM legs WHERE trip_id = ?").all(tripId) as LegPoint[]).map(located);
  const auto = req.body.leg_id === "auto";
  const explicitLeg = auto || req.body.leg_id == null ? null : Number(req.body.leg_id);
  if (explicitLeg !== null && !legs.some((l) => l.id === explicitLeg)) {
    throw Object.assign(new Error("That city isn't part of this trip"), { status: 400 });
  }

  const insert = db.prepare(
    `INSERT INTO places (trip_id, leg_id, name, category, lat, lng, duration_min, priority, notes, gmaps_url, status, source)
     VALUES (?, ?, ?, ?, ?, ?, 90, 'want', ?, ?, 'active', 'import')`
  );
  const rows: Row[] = [];
  const tx = db.transaction((items: ImportCandidate[]) => {
    for (const it of items) {
      // A candidate that carries a `note` field at all came from the share link, and its note is
      // authoritative even when empty — the address there restates the name and is already
      // covered by the coordinates and the Maps link. Takeout candidates have no note field, so
      // they keep the address as the stand-in they always had.
      const notes = typeof it.note === "string" ? it.note : (it.address || "");
      const legId = auto ? nearestLegId(legs, it.lat, it.lng) : explicitLeg;
      rows.push(["places", insert.run(tripId, legId, it.name, category, it.lat, it.lng, notes, it.gmaps_url || "").lastInsertRowid]);
    }
  });
  tx(items);
  bumpPlanVersion(tripId);
  res.json({ imported: items.length, rows });
}, anyStill)));

// ---------- FX rates (fx.ts: day rates from the ECB via Frankfurter, today's from open.er-api) ----------
/**
 * GET /fx/ILS → today's rates, { base, rates, cached? }; 502 when they can't be had (unchanged).
 * GET /fx/ILS?dates=2026-12-05,2026-12-06&symbols=JPY,KRW → also each date's rates, and never fails
 *   as a whole: { base, rates | null, latest: { status, as_of },
 *   history: { status, days, missing, too_old } }. `as_of` is when today's source last updated its
 *   rates: days ago, if it has been down since. `too_old` lists the missing dates more than ten
 *   years back, which are never fetched. A day in `days` is { rate_date, rates }, plus
 *   provisional: true while its own fixing may still be published. One call covers a whole trip:
 *   Expenses and Bookings share it, and make it again while open once it has run out (useRateBook in
 *   frontend/src/fx.ts). Upstream requests count against this account's per-minute budget.
 */
api.get("/fx/:base", wrap(async (req, res) => {
  const base = String(req.params.base).toUpperCase();
  if (!/^[A-Z]{3}$/.test(base)) throw Object.assign(new Error("base must be a 3-letter currency code"), { status: 400 });
  if (req.query.dates === undefined) {
    const latest = await getLatest(base, String(req.user.id));
    return res.json({ base, rates: latest.rates, ...(latest.cached ? { cached: true } : {}) });
  }
  const list = (v: unknown) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const dates = list(req.query.dates);
  const symbols = list(req.query.symbols).map((s) => s.toUpperCase());
  if (dates.length > MAX_DATES || !dates.every(isIsoDate)) {
    throw Object.assign(new Error(`dates must be at most ${MAX_DATES} YYYY-MM-DD dates`), { status: 400 });
  }
  if (symbols.length > MAX_SYMBOLS || !symbols.every((s) => /^[A-Z]{3}$/.test(s))) {
    throw Object.assign(new Error(`symbols must be at most ${MAX_SYMBOLS} 3-letter codes`), { status: 400 });
  }
  const [latest, history] = await Promise.all([
    getLatest(base, String(req.user.id)).catch(() => null),
    getHistory(base, dates, symbols.length ? symbols : null, String(req.user.id)),
  ]);
  res.json({
    base,
    rates: latest?.rates ?? null,
    latest: { status: latest ? "ok" : "unavailable", as_of: latest?.as_of ?? null },
    history,
  });
}));

// ---------- settings (admin-only: global config) ----------
const SETTING_KEYS = ["google_maps_api_key"];

api.get("/settings", requireAdmin, wrap((_req, res) => {
  const out: Record<string, string | null> = {};
  for (const k of SETTING_KEYS) out[k] = getSetting(k);
  const source = out.google_maps_api_key ? "db" : process.env.GOOGLE_MAPS_API_KEY ? "env" : null;
  out.google_maps_api_key = effectiveGmapsKey();
  res.json({ ...out, google_maps_key_source: source });
}));

api.put("/settings", requireAdmin, wrap((req, res) => {
  for (const k of SETTING_KEYS) {
    if (k in req.body && req.body[k] != null) setSetting(k, String(req.body[k]));
  }
  res.json({ ok: true });
}));

// Any authenticated user needs the effective Google Maps key for the map/places-autocomplete —
// that's global config, but reading it isn't admin-only the way editing it is.
api.get("/app-config", wrap((_req, res) => {
  const key = effectiveGmapsKey();
  res.json({ google_maps_api_key: key, google_maps_key_source: getSetting("google_maps_api_key") ? "db" : process.env.GOOGLE_MAPS_API_KEY ? "env" : null });
}));

api.get("/llm/defaults", wrap((_req, res) => {
  res.json({ default_models: DEFAULT_MODELS, default_plan_system_prompt: DEFAULT_PLAN_SYSTEM_PROMPT });
}));

// ---------- profile (per-user: LLM connection, budget, plan prompt, money) ----------
const PROFILE_FIELDS = [
  "llm_provider", "llm_api_key", "llm_model", "llm_price_in", "llm_price_out",
  "llm_monthly_budget", "plan_system_prompt", "home_currency", "auto_replan",
];

api.put("/profile", wrap((req, res) => {
  const cols = PROFILE_FIELDS.filter((f) =>
    f in req.body && req.body[f] != null && !(f === "llm_api_key" && String(req.body[f]).startsWith("saved:"))
  );
  const values = cols.map((c) => String(req.body[c]));

  // The display name isn't just a label: room invites accept it in place of an email, so two
  // accounts sharing one would make an invite a coin flip. Validated here rather than folded
  // into PROFILE_FIELDS, which writes whatever it is given.
  if ("display_name" in req.body) {
    const name = String(req.body.display_name ?? "").trim();
    if (!name) throw Object.assign(new Error("Display name can't be empty"), { status: 400 });
    if (name.length > 40) throw Object.assign(new Error("Display name is limited to 40 characters"), { status: 400 });
    const taken = db.prepare(
      "SELECT id FROM users WHERE LOWER(display_name) = LOWER(?) AND id != ?"
    ).get(name, req.user.id);
    if (taken) throw Object.assign(new Error("Someone else already uses that name — pick another"), { status: 409 });
    cols.push("display_name");
    values.push(name);
  }

  if (cols.length) {
    db.prepare(`UPDATE users SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`)
      .run(...values, req.user.id);
  }
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  res.json({ user: safeUser(user as any) });
}));

// List chat models available to the given (or saved) key, for the Profile dropdown.
api.post("/llm/models", wrap(async (req, res) => {
  const provider = (req.body.provider || req.user.llm_provider || "anthropic") as any;
  let key = String(req.body.api_key || "");
  if (!key || key.startsWith("saved:")) key = req.user.llm_api_key || "";
  if (!key) throw Object.assign(new Error("Enter an API key first, then load the model list"), { status: 400 });
  res.json({ models: await listModels(provider, key) });
}));

api.post("/settings/test", wrap(async (req, res) => {
  const cfg = loadLlmConfig(req.user);
  // For Gemini, validate the key and model name first — its errors are otherwise cryptic.
  if (cfg.provider === "gemini") {
    const r = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=50",
      { headers: { "x-goog-api-key": cfg.apiKey } }
    );
    const body = await r.text();
    if (!r.ok) {
      throw Object.assign(
        new Error(`Gemini rejected the API key (${r.status}). Get a key from https://aistudio.google.com/apikey — a Google *Maps* key will not work. Details: ${body.slice(0, 300)}`),
        { status: 502 }
      );
    }
    const models: string[] = (JSON.parse(body).models || []).map((m: any) => String(m.name).replace(/^models\//, ""));
    const wanted = cfg.model.replace(/^models\//, "");
    if (models.length && !models.includes(wanted)) {
      const suggestions = models.filter((m) => m.startsWith("gemini")).slice(0, 8).join(", ");
      throw Object.assign(
        new Error(`Model "${wanted}" is not available for this key. Try one of: ${suggestions}`),
        { status: 400 }
      );
    }
  }
  const reply = await complete("Reply with exactly: OK", "ping", cfg, "test", req.user.id);
  res.json({ ok: true, model: cfg.model, reply: reply.trim().slice(0, 100) });
}));

// Ask the provider itself about the key's budget/spend. Only OpenRouter exposes this.
api.get("/llm/provider-plan", wrap(async (req, res) => {
  const provider = req.user.llm_provider || "anthropic";
  const key = req.user.llm_api_key || "";
  if (!key) throw Object.assign(new Error("Save an API key first"), { status: 400 });
  if (provider !== "openrouter") {
    throw Object.assign(
      new Error("Only OpenRouter exposes billing via its API. For other providers check their billing console (or use the manual $/1M fields below)."),
      { status: 400 }
    );
  }
  const auth = { authorization: `Bearer ${key}` };
  const keyRes = await fetch("https://openrouter.ai/api/v1/key", { headers: auth });
  const keyText = await keyRes.text();
  if (!keyRes.ok) {
    throw Object.assign(new Error(`OpenRouter rejected the key (${keyRes.status}): ${keyText.slice(0, 200)}`), { status: 502 });
  }
  const k = JSON.parse(keyText).data || {};
  // Account-level credits; may be unavailable for some key types — tolerate failure.
  let credits: { total_credits: number; total_usage: number } | null = null;
  try {
    const credRes = await fetch("https://openrouter.ai/api/v1/credits", { headers: auth });
    if (credRes.ok) credits = ((await credRes.json()) as any).data ?? null;
  } catch { /* optional */ }
  res.json({
    label: k.label ?? "",
    is_free_tier: !!k.is_free_tier,
    key_usage_usd: k.usage ?? 0,
    key_limit_usd: k.limit ?? null,
    key_remaining_usd: k.limit != null ? Math.max(0, k.limit - (k.usage ?? 0)) : null,
    account_credits_usd: credits?.total_credits ?? null,
    account_usage_usd: credits?.total_usage ?? null,
  });
}));

// ---------- LLM usage / billing (per user) ----------
api.get("/llm/usage", wrap((req, res) => {
  const days = db.prepare(
    `SELECT substr(ts, 1, 10) AS day, SUM(input_tokens) AS input_tokens,
            SUM(output_tokens) AS output_tokens, COUNT(*) AS calls
     FROM llm_usage WHERE user_id = ? AND ts >= datetime('now', '-30 days')
     GROUP BY day ORDER BY day`
  ).all(req.user.id);
  const month = db.prepare(
    `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens, COUNT(*) AS calls
     FROM llm_usage WHERE user_id = ? AND ts >= date('now', 'start of month')`
  ).get(req.user.id);
  const totals = db.prepare(
    `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens, COUNT(*) AS calls
     FROM llm_usage WHERE user_id = ?`
  ).get(req.user.id);
  const recent = db.prepare(`SELECT * FROM llm_usage WHERE user_id = ? ORDER BY id DESC LIMIT 12`).all(req.user.id);
  res.json({ days, month, totals, recent });
}));
