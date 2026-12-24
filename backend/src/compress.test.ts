import { test, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { AddressInfo } from "node:net";
import { compress } from "./compress.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compress-test-"));
const script = Buffer.from("const stop = { name: 'Senso-ji', day: 1 };\n".repeat(2000));
fs.writeFileSync(path.join(dir, "app.js"), script);

const app = express();
app.use(compress);
app.use("/assets", express.static(dir, { immutable: true, maxAge: "1y" }));
app.get("/trip", (_req, res) => res.json({ stops: Array.from({ length: 200 }, (_, i) => ({ id: i, name: "Senso-ji" })) }));
app.get("/photo", (_req, res) => res.type("image/jpeg").send(Buffer.alloc(5000, 7)));
app.get("/events", (_req, res) => {
  // The headers GET /trips/:id/events sends.
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" });
  res.write("event: job\ndata: null\n\n");
});
const server = app.listen(0);
after(() => { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true }); });

type Answer = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };
function get(url: string, headers: Record<string, string> = {}, untilFirstBytes = false): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.get({ port: (server.address() as AddressInfo).port, path: url, headers: { "accept-encoding": "gzip", ...headers } }, (res) => {
      const parts: Buffer[] = [];
      const answer = () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts) });
      res.on("data", (d) => { parts.push(d); if (untilFirstBytes) { answer(); req.destroy(); } });
      res.on("end", answer);
    });
    req.on("error", reject);
  });
}

test("a script and a trip travel compressed, and unpack to the same bytes", async () => {
  const js = await get("/assets/app.js");
  assert.equal(js.headers["content-encoding"], "gzip");
  assert.equal(js.headers.vary, "Accept-Encoding");
  assert.ok(js.body.length < script.length / 3);
  assert.deepEqual(zlib.gunzipSync(js.body), script);
  assert.equal((await get("/trip")).headers["content-encoding"], "gzip");
});

test("an unchanged file still answers 304 with the same ETag", async () => {
  const first = await get("/assets/app.js");
  const again = await get("/assets/app.js", { "if-none-match": first.headers.etag!, "cache-control": "max-age=0" });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
});

test("the rest of a half-downloaded file comes plain, so it fits the half the browser has", async () => {
  const rest = await get("/assets/app.js", { range: "bytes=40000-" });
  assert.equal(rest.status, 206);
  assert.equal(rest.headers["content-encoding"], undefined);
  assert.deepEqual(rest.body, script.subarray(40000));
});

test("a photo is sent as it is", async () => {
  const photo = await get("/photo");
  assert.equal(photo.headers["content-encoding"], undefined);
  assert.equal(photo.body.length, 5000);
});

test("a live event arrives at once, not when the stream ends", { timeout: 2000 }, async () => {
  const stream = await get("/events", {}, true);
  assert.equal(stream.headers["content-encoding"], undefined);
  assert.equal(stream.body.toString(), "event: job\ndata: null\n\n");
});
