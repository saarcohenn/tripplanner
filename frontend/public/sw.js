// TripPlanner service worker: network-first app shell, cache-first hashed assets, API never cached.
// The version is the rollback lever: bump it whenever caching changes or a release must not be
// served from an old cache — activation deletes every cache with any other name. And if an
// installed copy ever gets stuck, opening /?reset unregisters this worker (see main.tsx).
// v3: the server used to answer a missing /assets file with the app's HTML, which v2 stored under
// that .js name; the new name drops any such entry from installed phones.
const CACHE = "tripplanner-v3";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) {
    return; // live data and mutations always hit the network
  }

  if (event.request.mode === "navigate") {
    // Network-first for the app shell so new deployments show up; cached shell only when offline.
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          // Only a good page becomes the offline shell. Caching whatever came back meant a 502
          // from a container mid-deploy could be what an offline phone showed for days.
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put("/", copy));
          }
          return res;
        })
        .catch(() => caches.match("/"))
    );
    return;
  }

  // Cache-first for static assets (vite hashes filenames, so stale hits are impossible).
  event.respondWith(
    caches.match(event.request).then(
      (hit) =>
        hit ||
        fetch(event.request).then((res) => {
          // An HTML answer for a script or image is some server's fallback page, not the file.
          // Stored, it would keep breaking that URL until the cache name changes.
          const html = (res.headers.get("content-type") || "").startsWith("text/html");
          if (res.ok && !html) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(event.request, copy));
          }
          return res;
        })
    )
  );
});
