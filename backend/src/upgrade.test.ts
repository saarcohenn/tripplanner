// Run: cd backend && npm test
// A database made by the first release, opened by this one: it gets every column a new one has. A
// column that only stands in CREATE TABLE never reaches a database that exists already, and then
// every save that names it fails there, while all the other tests (new databases) pass.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tripplanner-upgrade-test-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
async function columns(name: string, sql = "") {
  process.env.DATA_DIR = path.join(dir, name);
  fs.mkdirSync(process.env.DATA_DIR);
  if (sql) new Database(path.join(process.env.DATA_DIR, "tripplanner.db")).exec(sql).close();
  const { db } = await import(`./db.js?${name}`);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[];
  return Object.fromEntries(tables.map((t) => [t, (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name).sort()]));
}

test("a database from the first release gets every table and column a new one has", async () => {
  const first = fs.readFileSync(new URL("./first-release.sql", import.meta.url), "utf8");
  assert.deepEqual(await columns("old", first), await columns("new"));
});

test("a column that can't be added stops the start: without it, every save that names it would fail", async () => {
  await assert.rejects(columns("odd", "CREATE VIEW trips AS SELECT 1 AS id"), /add a column to a view/i);
});
