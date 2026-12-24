// The server itself, on a spare port with a throwaway database: cookies set by other apps at the
// same address must not lock a browser out. Node alone refuses a request over 16 KB of headers.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tripplanner-headers-test-"));
let port = 0;
let server: ChildProcess;
let stopped: Promise<unknown>;

/** The status GET /api/health answers a request carrying `kb` KB of cookies with. */
const health = (kb: number) => new Promise<number>((resolve, reject) => {
  const cookie = Array.from({ length: kb }, (_, i) => `other_app_${i}=${"x".repeat(1000)}`).join("; ");
  http.get({ port, path: "/api/health", headers: cookie ? { cookie } : {} }, (res) => { res.resume(); resolve(res.statusCode!); }).on("error", reject);
});

before(async () => {
  const spare = net.createServer().listen(0);
  await new Promise((r) => spare.once("listening", r));
  port = (spare.address() as AddressInfo).port;
  await new Promise((r) => spare.close(r));
  server = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./index.ts", import.meta.url))], {
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port) }, stdio: "ignore",
  });
  stopped = new Promise((r) => server.once("exit", r));
  for (let i = 0; ; i++) {
    if (await health(0).then((s) => s === 200, () => false)) return;
    assert.ok(i < 100, "the server didn't start");
    await new Promise((r) => setTimeout(r, 100));
  }
});
after(async () => {
  server.kill();
  await stopped;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("40 KB of cookies from other apps at the same address don't lock the browser out", async () => {
  assert.equal(await health(40), 200);
});
