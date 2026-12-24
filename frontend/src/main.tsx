import React, { Suspense, lazy } from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import ErrorBoundary from "./components/ErrorBoundary";
import { connection, OfflineError, probeServer } from "./connection";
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

// Most save handlers don't catch their own errors. Offline, that used to be a tap that silently
// did nothing; now a change that couldn't reach the server makes the offline notice say so: that
// nothing changed when it was never sent or was turned away on the way, or to check once back
// online when it went out and no answer came back (the server may have saved it; trying again
// doesn't add it twice, see add in api.ts). A read that failed, say the trip re-read after a save
// that worked, changed nothing.
window.addEventListener("unhandledrejection", (e) => {
  if (e.reason instanceof OfflineError) {
    e.preventDefault();
    if (e.reason.sent) connection.unsure();
    else if (e.reason.sent === false) connection.blocked();
  }
});

// Kill switch: opening /?reset drops the service worker and everything it cached (the app's
// files and the trip copy kept for the road), then reloads clean from the server. It's the undo
// for the day an installed copy keeps serving a broken shell after a bad deploy or a rollback —
// no deleting and re-adding the home-screen icon. Only once TripPlanner answers: while it can't be
// reached there is nothing to reload from, and this used to trade a copy that opens for an error page.
const resetting = new URLSearchParams(location.search).has("reset");
if (resetting) {
  (async () => {
    try {
      if (!(await probeServer())) return;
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
