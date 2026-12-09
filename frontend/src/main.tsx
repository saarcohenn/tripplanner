import React, { Suspense, lazy } from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import ErrorBoundary from "./components/ErrorBoundary";
import "leaflet/dist/leaflet.css";
import "./styles.css";

// /?kitchen — every component in every state, for checking a design change (no login, no data).
const KitchenSink = lazy(() => import("./components/KitchenSink"));
const kitchen = new URLSearchParams(location.search).has("kitchen");

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {/* Last line of defence; App also wraps each page in its own boundary so a crash there
        leaves the navigation standing. */}
    <ErrorBoundary>
      {kitchen ? <Suspense fallback={null}><KitchenSink /></Suspense> : <App />}
    </ErrorBoundary>
  </React.StrictMode>
);

// Kill switch: opening /?reset drops the service worker and everything it cached, then reloads
// clean from the server. It's the undo for the day an installed copy keeps serving a broken
// shell after a bad deploy or a rollback — no deleting and re-adding the home-screen icon.
const resetting = new URLSearchParams(location.search).has("reset");
if (resetting) {
  (async () => {
    try {
      const regs = (await navigator.serviceWorker?.getRegistrations()) ?? [];
      await Promise.all(regs.map((r) => r.unregister()));
      if ("caches" in window) await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
    } finally {
      location.replace("/");
    }
  })();
}

// PWA: offline shell + installability. Requires HTTPS (or localhost); silently skipped otherwise.
if ("serviceWorker" in navigator && import.meta.env.PROD && !resetting) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}
