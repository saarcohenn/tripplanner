import express from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { api } from "./routes.js";
import { authRouter } from "./authRoutes.js";

const app = express();
app.use(express.json({ limit: "5mb" }));
app.get("/api/health", (_req, res) => res.json({ ok: true }));
app.use("/api/auth", authRouter);
app.use("/api", api);
// An API path no route knows answers in JSON like every other API error, never with the app's
// HTML page. (Signed out, requireUser has already answered 401.)
app.use("/api", (_req, res) => res.status(404).json({ error: "Not found" }));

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
app.listen(port, () => console.log(`TripPlanner API listening on :${port}`));
