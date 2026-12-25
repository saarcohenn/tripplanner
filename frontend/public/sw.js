// TripPlanner service worker: network-first app shell, cache-first hashed assets, and a read-only
// copy, for the road, of the few API reads Overview (the Today card) and Plan render from. Every
// other API read, and every change, goes straight to the network.
// CACHE is the rollback lever for the app's files: bump it whenever a release must not be served
// from an old cache — activation deletes every cache with any other name. The file list below is
// rewritten by every build, so this file changes with each release and phones pick it up without a
// bump. Bump DATA whenever the shape of the stored copy changes. And if an installed copy ever gets
// stuck, opening /?reset unregisters this worker and drops both caches (see main.tsx).
// v3: the server used to answer a missing /assets file with the app's HTML, which v2 stored under
// that .js name; the new name drops any such entry from installed phones.
const CACHE = "tripplanner-v3";
const DATA = "tripplanner-data-v1";

// This release's files, written in by the build (offlineFiles() in vite.config.ts). `assets` is
// every file under /assets: activation deletes the cached ones not on it, so the cache doesn't grow
// with every release. `shell` is what the app can't open offline without, the first screen's
// chunk and everything it imports plus the same for each page in OFFLINE_PAGES (pages.ts): install
// downloads it all before this worker takes over. Left null, as in public/ (the dev server never
// registers this worker), nothing is checked, precached by list or pruned.
const BUILD = /* offline-files */ null;
const ASSETS = BUILD ? new Set(BUILD.assets) : null;
const SHELL = BUILD ? BUILD.shell : [];

// The only API reads ever stored. A new endpoint is never cached by accident: anything not listed
// here — LLM keys and usage, settings, profile, admin, other users, notifications, FX, the Maps key
// in /app-config, the SSE stream — goes straight to the network exactly as before. So does any
// other spelling of a listed read (another query string, case or form of the id): each read has
// one key (copyKey), since a copy under a second key would skip the redaction, wipes and pruning
// below, which go by that key. A plain link to /api/auth/me?x was enough to store all of /auth/me.
const OFFLINE_COPY = [
  /^\/api\/auth\/bootstrap-status$/,
  /^\/api\/auth\/me$/,
  /^\/api\/trips$/,
  /^\/api\/trips\/[1-9]\d*$/,
  /^\/api\/trips\/[1-9]\d*\/plan\/day-advice$/,
  /^\/api\/places\/[1-9]\d*\/insight$/,
];
// What the stored /auth/me keeps: who you are. Never the LLM provider, model, prices, budget or
// prompt, and not one character of the key — only whether there is one.
const ME_FIELDS = ["id", "email", "display_name", "role", "status", "home_currency", "auto_replan"];
// How long app start waits on a weak signal before showing the copy. Only requests the page marks
// as part of start-up (x-tp-boot) are cut short; every other read waits for the network as before.
const BOOT_WAIT_MS = 3000;

let generation = 0; // bumped by every wipe: a response that set out before it is never stored
let weakUntil = 0;  // after a failed or slow read, start-up reads use the copy at once for a while
let instead = "none"; // what answered in TripPlanner's place then: its HTTP status, "none" if nothing did

/** The key a read's copy is kept under: its path, plus the day for a day's review. Null if none. */
function copyKey(url) {
  if (!OFFLINE_COPY.some((re) => re.test(url.pathname))) return null;
  if (!url.pathname.endsWith("/day-advice")) return url.search ? null : url.pathname;
  const day = url.searchParams.get("day_id");
  return day && [...url.searchParams.keys()].length === 1 ? `${url.pathname}?day_id=${encodeURIComponent(day)}` : null;
}
const typeOf = (res) => res.headers.get("content-type") || "";
const isHtml = (res) => typeOf(res).startsWith("text/html");
const isJson = (res) => typeOf(res).includes("json");

/** The /assets files a page names (its entry script, the chunks it preloads, its CSS). */
const namedAssets = (html) => [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]))];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  // Everything an offline launch needs, the page, its files and Plan's, is in the cache before this
  // worker takes over. If any of it doesn't arrive, the install fails and the worker in charge keeps
  // serving until the next launch tries again: taking over half-cached is how a phone ended up with
  // no cache at all, since activation deletes the previous release's.
  event.waitUntil(precache());
});

async function precache() {
  const cache = await caches.open(CACHE);
  const page = await fetch("/", { cache: "no-cache" });
  if (!page.ok || !isHtml(page) || page.redirected) throw new Error(`the app's page answered ${page.status}`);
  const named = namedAssets(await page.clone().text());
  if (!named.some((u) => u.endsWith(".js"))) throw new Error("that page isn't the app's");
  // The page and this worker are one release; a page naming files outside the list means a deploy
  // landed mid-install. The next launch tries again with the new worker.
  if (ASSETS && named.some((u) => !ASSETS.has(u))) throw new Error("the page is from another release");
  await Promise.all([...new Set([...named, ...SHELL])].map((u) => keepAsset(cache, u)));
  await cache.put("/", page);
}

/** Puts one of the app's files in the cache unless it's there. Throws if it can't be fetched. */
async function keepAsset(cache, url) {
  if (await cache.match(url)) return;
  const res = await fetch(url);
  // An HTML answer for a script or image is some server's fallback page, not the file. Stored, it
  // would keep breaking that URL until the cache name changes.
  if (!res.ok || isHtml(res)) throw new Error(`${url} answered ${res.status}`);
  await cache.put(url, res);
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== DATA).map((k) => caches.delete(k))))
      .then(() => prune().catch(() => {}))
      .then(() => self.clients.claim())
  );
});

/** Drops cached files of earlier releases, so the cache holds about one release, not all of them. */
async function prune() {
  if (!ASSETS) return;
  const cache = await caches.open(CACHE);
  // Never strand the page an offline launch opens: only when every file it names is on this
  // release's list (always, right after this worker's own install).
  const page = await cache.match("/");
  if (page && namedAssets(await page.text()).some((u) => !ASSETS.has(u))) return;
  for (const req of await cache.keys()) {
    const path = new URL(req.url).pathname;
    if (path.startsWith("/assets/") && !ASSETS.has(path)) await cache.delete(req);
  }
}

// Changes to DATA run one at a time, so a wipe can never interleave with a store: a store that
// comes after a wipe sees the new generation and drops its answer.
let dataQueue = Promise.resolve();
function exclusive(fn) {
  const run = dataQueue.then(fn);
  dataQueue = run.catch(() => {});
  return run;
}

/** Drops the whole offline copy: logout, a successful login, a 401, or another account. */
function wipeData() {
  generation++;
  return exclusive(() => caches.delete(DATA));
}

self.addEventListener("message", (event) => {
  const msg = event.data || {};
  if (msg.type === "tp-wipe") event.waitUntil(wipeData());
  // The page names the reads its offline copy needs once it is signed in and this worker controls
  // it — its own first loads may have run before the worker took over, and so were never stored.
  if (msg.type === "tp-warm" && Array.isArray(msg.api)) event.waitUntil(warm(msg.api));
});

async function warm(urls) {
  for (const u of urls) {
    const url = new URL(u, location.origin);
    const key = url.origin === location.origin && copyKey(url);
    if (!key || (await caches.match(key, { cacheName: DATA }))) continue;
    const gen = generation;
    const sent = Date.now();
    try { await keep(key, await fetch(key, { cache: "no-store" }), gen, sent); } catch { /* offline: the next warm-up tries again */ }
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  // Matched in any letter case: Express routes /API/… to the API too, and the cache-first branch
  // below would store such an answer outside every wipe.
  const path = url.pathname.toLowerCase();
  if (path.startsWith("/api/")) {
    if (req.method === "GET") {
      const key = copyKey(url);
      if (key) event.respondWith(networkFirst(event, key));
      return; // every other read is live and never stored
    }
    // Every change of who is signed in starts from an empty copy (sessionChange).
    if (/^\/api\/auth\/(login|logout|setup)$/.test(path)) event.respondWith(sessionChange(req));
    return; // changes always go to the network, and fail there when offline
  }

  if (req.method !== "GET") return;

  if (req.mode === "navigate") {
    event.respondWith(openPage(event, isAppPage(path)));
    return;
  }

  // Cache-first for static assets (vite hashes filenames, so stale hits are impossible).
  event.respondWith(
    caches.open(CACHE).then((cache) => cache.match(req)).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          // An HTML answer for a script or image is some server's fallback page, not the file.
          // Stored, it would keep breaking that URL until the cache name changes.
          if (res.ok && !isHtml(res)) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
    )
  );
});

/**
 * One of the app's own pages: a path outside /api with no file extension, which TripPlanner always
 * answers with its HTML (backend/src/index.ts). A file (an image, the manifest) isn't one.
 */
function isAppPage(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return path !== "/api" && !path.startsWith("/api/") && name.lastIndexOf(".") <= 0;
}

/**
 * Whether a page load's answer goes to the screen as it is: the app's HTML, or a redirect, a
 * request to sign in or a refusal, which the cached page must never hide: an auth proxy's sign-in
 * (oauth2-proxy sends its page as a 403), a firewall's block page, the browser's credential prompt.
 * Anything else on one of the app's pages is something in between answering for TripPlanner: a
 * proxy's error page, whatever its status or type (Traefik's plain-text 404 while a container is
 * recreated, a tunnel's 530, any 5xx).
 */
const shownAsIs = (res) =>
  (res.ok && isHtml(res)) || res.type === "opaqueredirect" || [401, 403, 407].includes(res.status);

/**
 * Network-first for the app shell so new deployments show up; for the app's own pages, the cached
 * page when offline, when a proxy's error page answers in TripPlanner's place (shownAsIs), or when the
 * network hasn't answered within the time start-up reads wait (BOOT_WAIT_MS): on one bar, or on
 * Wi-Fi that connects and carries nothing, the page request alone used to leave a blank screen for
 * as long as it took, or for good. A file gets whatever the network answers. /?reset always waits
 * for the network: it is the way out of a broken cached page.
 */
async function openPage(event, appPage) {
  let kept;
  const network = fetch(event.request).then((res) => {
    // The page goes to the screen at once; it becomes the offline page only once its files are in.
    if (appPage && res.ok && isHtml(res) && !res.redirected) kept = keepPage(res.clone());
    return res;
  });
  // Kept even when it lands after the cached page went to the screen: the next launch opens it.
  event.waitUntil(network.then(() => kept, () => {}));
  const cached = appPage ? await cachedPage() : undefined;
  const reset = new URL(event.request.url).searchParams.has("reset");
  const res = await settle(network, cached && !reset ? BOOT_WAIT_MS : Infinity);
  if (res && (!cached || shownAsIs(res))) return res;
  if (cached) { // and the start-up reads that follow use the copy at once, and say why
    weakUntil = Date.now() + 30_000;
    instead = res ? `${res.status}` : "none";
  }
  return cached || res || Response.error();
}

const cachedPage = () => caches.open(CACHE).then((c) => c.match("/"));

/**
 * Makes `res` the page an offline launch opens, but only once every file it names is in the cache.
 * Stored first, a page whose entry chunk never arrived (one bar, the first launch after a deploy)
 * would open blank next time offline, with no reload button on an installed iPhone app.
 * And only a page of this worker's own release. The first launch after a deploy fetches the new
 * page while the previous worker is still in charge, and that worker knows nothing of the new
 * release's other files: it used to store the new page as soon as the files the page names were
 * in, before Plan's, so an offline Plan broke whenever the new worker's install didn't finish.
 * The new worker's install stores its page itself, together with all of the shell.
 */
async function keepPage(res) {
  try {
    const named = namedAssets(await res.clone().text());
    if (!named.some((u) => u.endsWith(".js"))) return; // not the app's page (a Wi-Fi login page)
    if (ASSETS && named.some((u) => !ASSETS.has(u))) return; // another release's
    const cache = await caches.open(CACHE);
    await Promise.all([...new Set([...named, ...SHELL])].map((u) => keepAsset(cache, u)));
    await cache.put("/", res);
  } catch { /* a file didn't arrive: the previous page, whose files are all here, stays */ }
}

/**
 * Logging in, setting up or logging out starts a new session: nothing read before it is stored,
 * and the copy is dropped, but only once the server has said yes. Tried while the server is down,
 * or answered by a proxy's error page, it leaves the copy as it was, like the session it couldn't
 * change: a logout that never reached the server used to delete the copy for the road and leave
 * you signed in, with the app saying nothing had changed.
 */
async function sessionChange(req) {
  generation++;
  const res = await fetch(req);
  if (res.ok && isJson(res)) await wipeData();
  return res;
}

/**
 * Network first; the stored copy only when the network fails — or, during app start, when it is
 * too slow — so an online reader always sees live data (and a refresh right after an edit can never
 * be answered with the copy from before it).
 */
async function networkFirst(event, key) {
  const gen = generation;
  const sent = Date.now();
  // A copy that is the server's answer as it was (all but /auth/me's, which is redacted) is asked
  // about by its ETag: unchanged, the server sends a 304 with no body, and the page gets the copy's
  // as a live answer. The browser keeps no API answer to ask with (no-store), so every launch used
  // to download the whole trip again, seconds on one bar.
  const held = key === "/api/auth/me" ? null : await caches.match(key, { cacheName: DATA }).catch(() => null);
  const etag = held?.headers.get("x-tp-etag");
  let req = event.request;
  if (etag) {
    const headers = new Headers(req.headers);
    headers.set("if-none-match", etag);
    // Otherwise the browser marks this no-store read "no-cache", a reload past every cache, which
    // Express answers in full however unchanged; "max-age=0" still gets past any cache in between.
    headers.set("cache-control", "max-age=0");
    req = new Request(req, { headers });
  }
  // Past the browser's HTTP cache, which never keeps an API answer anyway: there (in Chrome at
  // least) a second read of the same URL waits for the first one's answer before it even sets out,
  // so a refresh right after an app start served from the copy would sit through both on one bar.
  // Given up after a minute: the page can't stop a request that goes through here, and over HTTP/1.1
  // six that hang leave no connection for anything else.
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 60_000);
  const network = fetch(req, { cache: "no-store", signal: stop.signal })
    .then((res) => (etag && res.status === 304 ? unchanged(key, held, gen, sent) : keep(key, res, gen, sent)));
  const boot = event.request.headers.has("x-tp-boot");
  const weak = boot && Date.now() < weakUntil;
  // Until this read fails too, the page load or read that failed just before it says why.
  let why = weak ? instead : "none";
  // A late answer still refreshes the copy.
  event.waitUntil(network.then(() => {}, (e) => { why = `${e.status || "none"}`; }));
  const live = await settle(network, boot ? (weak ? 0 : BOOT_WAIT_MS) : Infinity);
  if (live) { weakUntil = 0; return live; }

  // One given up on set out a minute ago, which says nothing about the connection now.
  if (!stop.signal.aborted) {
    weakUntil = Date.now() + 30_000;
    instead = why;
  }
  const copy = await caches.match(key, { cacheName: DATA });
  if (copy) return saying(why, copy); // stamped x-tp-copy / x-tp-saved-at when it was stored
  try { return await network; } catch { return saying(why, offlineReply()); }
}

/** What the page gets in TripPlanner's place, with what had answered instead, so the notice can say why. */
async function saying(why, res) {
  const headers = new Headers(res.headers);
  headers.set("x-tp-instead", why);
  return new Response(await res.text(), { status: res.status, headers });
}

/** The response, or null if it failed or is still pending after `ms`. */
function settle(promise, ms) {
  const failed = promise.catch(() => null);
  if (ms === Infinity) return failed;
  return Promise.race([failed, new Promise((r) => setTimeout(r, ms, null))]);
}

/**
 * Checks a live answer and stores a stamped copy of a good one. Returns what the page gets: the
 * live answer whenever TripPlanner gave one, stored or not. A copy that can't be written (a full
 * disk) used to make the page get the old copy instead, with signal, and stay read-only.
 */
async function keep(key, res, gen, sent) {
  // Only TripPlanner's own JSON is an answer from TripPlanner. Anything else, whatever its status
  // — a proxy's 502 page while the server restarts, a captive portal's 511 or login page, an auth
  // proxy's HTML 401, any redirect — means the server wasn't reached: the page gets the copy, and
  // nothing is wiped or overwritten.
  if (res.redirected || !isJson(res)) {
    // A redirect the page asked not to follow has no status of its own.
    throw Object.assign(new Error("not the TripPlanner API"), { status: res.status || 302 });
  }
  try { await store(key, res, gen, sent); } catch { /* not stored: the copy stays as it was */ }
  return res;
}

/** The server said the copy is still its answer (a 304): stamped afresh, and the page's live answer. */
async function unchanged(key, held, gen, sent) {
  const body = await held.text();
  const etag = held.headers.get("x-tp-etag");
  await exclusive(async () => {
    if (gen !== generation) return; // a wipe happened while this was in flight
    const cache = await caches.open(DATA);
    const now = await cache.match(key);
    if (now?.headers.get("x-tp-etag") !== etag || newer(now, sent)) return;
    await cache.put(key, stamped(body, sent, etag));
    if (key === "/api/trips") await dropUnlisted(cache, body, sent); // the same list, as of now
  }).catch(() => { /* not stamped: the copy stays as it was */ });
  return new Response(body, { headers: { "content-type": "application/json; charset=utf-8", etag } });
}

/** A copy as stored: when its read set out (so the notice never makes it look newer than it is),
 *  and the server's ETag when the body is the server's own. */
function stamped(body, sent, etag) {
  return new Response(body, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-tp-copy": "1",
      "x-tp-saved-at": new Date(sent).toISOString(),
      ...(etag ? { "x-tp-etag": etag } : {}),
    },
  });
}

/** When a stored copy's read set out (x-tp-saved-at), or 0. */
const savedAt = (res) => (res && Date.parse(res.headers.get("x-tp-saved-at") || "")) || 0;
/**
 * Whether what is stored came from a read sent after `sent`, so an answer to an earlier one is
 * older news: on a slow downlink answers can land in either order, and the last to land used to
 * replace a newer copy and claim to be the newest. A stamp ahead of now means the clock was turned
 * back since; it doesn't count.
 */
const newer = (stored, sent) => { const at = savedAt(stored); return at > sent && at <= Date.now(); };

async function store(key, res, gen, sent) {
  if (res.status === 401) return wipeData(); // the session ended
  if (res.status === 403 || res.status === 404) {
    // Deleted, or you were taken out of the room it is shared in: stop showing it offline.
    return exclusive(async () => {
      if (gen !== generation || !(await caches.has(DATA))) return;
      const cache = await caches.open(DATA);
      if (!newer(await cache.match(key), sent)) await cache.delete(key);
      if (/^\/api\/trips\/\d+$/.test(key)) await dropUnlistedInsights(cache, sent);
    });
  }
  if (!res.ok) return; // any other error from our server: shown as before, never stored

  let body = await res.clone().text();
  let etag = res.headers.get("etag");
  if (key === "/api/auth/me") {
    etag = null; // what is stored isn't the server's answer: never asked about by its ETag
    const me = JSON.parse(body).user;
    if (!me) return wipeData(); // signed out
    const kept = await caches.match(key, { cacheName: DATA }).then((r) => r?.json()).catch(() => null);
    if (kept?.user && kept.user.id !== me.id) { await wipeData(); gen = generation; } // another account
    const safe = Object.fromEntries(ME_FIELDS.filter((f) => f in me).map((f) => [f, me[f]]));
    safe.llm_api_key = me.llm_api_key ? "saved:…" : null;
    body = JSON.stringify({ user: safe });
  }
  await exclusive(async () => {
    if (gen !== generation) return; // a wipe happened while this was in flight
    const cache = await caches.open(DATA);
    if (newer(await cache.match(key), sent)) return;
    await cache.put(key, stamped(body, sent, etag));
    if (key === "/api/trips") await dropUnlisted(cache, body, sent);
  });
}

/**
 * Trips no longer in your list (deleted, or no longer shared with you) leave the copy too, unless
 * kept by a read sent after this list's.
 */
async function dropUnlisted(cache, list, sent) {
  const ids = new Set(JSON.parse(list).map((t) => String(t.id)));
  for (const r of await cache.keys()) {
    const m = new URL(r.url).pathname.match(/^\/api\/trips\/(\d+)(\/|$)/);
    if (m && !ids.has(m[1]) && !newer(await cache.match(r), sent)) await cache.delete(r);
  }
  await dropUnlistedInsights(cache, sent);
}

/**
 * Place insights that no kept trip lists any more leave the copy with their trip: one is written
 * from the place's name and its owner's note, which a trip no longer shared with you takes along.
 * Kept when read after `sent`, like a trip.
 */
async function dropUnlistedInsights(cache, sent) {
  const listed = new Set();
  const keys = await cache.keys();
  for (const r of keys) {
    if (!/^\/api\/trips\/\d+$/.test(new URL(r.url).pathname)) continue;
    const trip = await cache.match(r).then((t) => t?.json()).catch(() => null);
    for (const p of trip?.places || []) listed.add(String(p.id));
  }
  for (const r of keys) {
    const m = new URL(r.url).pathname.match(/^\/api\/places\/(\d+)\/insight$/);
    if (m && !listed.has(m[1]) && !newer(await cache.match(r), sent)) await cache.delete(r);
  }
}

/** No connection and no copy of this read: a clear answer instead of a bare network error. */
function offlineReply() {
  return new Response(JSON.stringify({ error: "You're offline, and this isn't saved on this phone yet." }), {
    status: 503,
    headers: { "content-type": "application/json; charset=utf-8", "x-tp-offline": "1" },
  });
}
