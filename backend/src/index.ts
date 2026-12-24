import express from "express";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { api } from "./routes.js";
import { authRouter } from "./authRoutes.js";
import { compress } from "./compress.js";

const app = express();
app.use(compress);
app.use(express.json({ limit: "5mb" }));
// API answers are never stored by the browser: the service worker's copy for the road (redacted,
// and wiped on logout) is the only one kept on a phone. A route that sets its own Cache-Control
// after this, like the place photo, keeps it.
app.use("/api", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
app.get("/api/health", (_req, res) => res.json({ ok: true }));
app.use("/api/auth", authRouter);
app.use("/api", api);
// An API path no route knows answers in JSON like every other API error, never with the app's
// HTML page. (Signed out, requireUser has already answered 401.)
app.use("/api", (_req, res) => res.status(404).json({ error: "Not found" }));
// So does a request that fails before any route runs: a body over the limit above, or JSON that
// doesn't parse. Express's own error page is HTML, and the app takes an HTML answer for something
// between the phone and TripPlanner, so a file that was too big came out as "You're offline".
app.use("/api", (err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  const status = Number(err?.status || err?.statusCode) || 500;
  res.status(status).json({
    error: err?.type === "entity.too.large" ? "That's too big to send (5 MB at most)."
      : status < 500 ? "TripPlanner couldn't read that request."
      : "Something went wrong on the server.",
  });
});

// In the Docker image the built frontend is copied next to dist/ as public/.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, "../public");
if (fs.existsSync(publicDir)) {
  // Vite's hashed output: a file's name changes whenever its content does, so it can be cached
  // for a year. A name that isn't there (an old page's file after a deploy) must be a 404, never
  // the app's HTML: the service worker stores asset answers, and HTML kept under a .js name
  // breaks that page until the cache is renamed. A 404 lets the app reload onto the new release.
  app.use("/assets", express.static(path.join(publicDir, "assets"), { immutable: true, maxAge: "1y" }));
  app.use("/assets", (_req, res) => res.status(404).type("text/plain").send("Not found"));
  app.use(express.static(publicDir, { index: false }));
  // Page loads get the app (revalidated every time, so a deploy reaches phones); any other
  // missing file, one with an extension, is a plain 404.
  app.get("*", (req, res, next) => {
    if (req.path === "/api" || req.path.startsWith("/api/") || path.extname(req.path)) return next();
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(publicDir, "index.html"));
  });
}

// Dev default is 8090 so it can run next to the production container on 8080.
const port = Number(process.env.PORT || (process.env.NODE_ENV === "production" ? 8080 : 8090));
// Cookies are shared by everything at the same address: other apps on other ports, a sign-in proxy.
// Together they can pass Node's 16 KB of headers, and then every request is refused (a bare 431)
// before any code here runs, for good, until that browser's cookies are cleared.
http.createServer({ maxHeaderSize: 64 * 1024 }, app)
  .listen(port, () => console.log(`TripPlanner API listening on :${port}`));
