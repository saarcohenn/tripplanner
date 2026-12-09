import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft, Bell, CalendarDays, Compass, Ellipsis, Hourglass, House, LogOut, MapPin, Moon, Plus, Sun,
  Trash2, TriangleAlert, Wallet, X,
} from "lucide-react";
import { api } from "./api";
import type { AppConfig, Notification, PlanJob, Trip, TripDetail, User } from "./types";
import OverviewTab from "./components/OverviewTab";
import {
  BookingsTab, ExpensesTab, ImportTab, PlacesTab, PlanTab, ProfileTab, RoomsTab, SettingsTab, TodosTab,
  preloadPage, warmPages,
} from "./pages";
import PageLoading from "./components/PageLoading";
import SetupAdminForm from "./components/SetupAdminForm";
import AuthGate from "./components/AuthGate";
import ErrorBoundary from "./components/ErrorBoundary";

const TABS = ["Overview", "Places", "Plan", "Todos", "Bookings", "Expenses", "Import", "Sharing", "Profile", "Settings"] as const;
type Tab = (typeof TABS)[number];
/** Pages scoped to the selected trip vs. app-wide pages (drawer groups them separately). */
const TRIP_TABS: Tab[] = ["Overview", "Places", "Plan", "Todos", "Bookings", "Expenses"];
/**
 * The phone's bottom bar: the four pages you reach for while actually travelling, under the thumb.
 * Everything else (todos, bookings, other trips, the app pages) is one tap away in More, which
 * opens the drawer. This replaced a top-left hamburger — the one corner a thumb can't reach.
 */
const THUMB_TABS: { tab: Tab; Icon: typeof House }[] = [
  { tab: "Overview", Icon: House },
  { tab: "Plan", Icon: CalendarDays },
  { tab: "Places", Icon: MapPin },
  { tab: "Expenses", Icon: Wallet },
];

// A deep link or a reload on another page (/#Plan): fetch that page's code now, in parallel
// with the sign-in check, rather than after it. Not decoded: tab names are plain words, and a
// malformed hash would make decodeURIComponent throw here, before any error boundary exists.
const startTab = window.location.hash.slice(1);
preloadPage(startTab === "Map" ? "Places" : startTab);

// The trip on screen survives a reload: a page whose code a deploy renamed reloads the app once
// (lazyPage.tsx), and so does the notice's Reload button. The hash keeps only the page.
const TRIP_KEY = "tripId";
function savedTripId(): number | null {
  try { return Number(sessionStorage.getItem(TRIP_KEY)) || null; } catch { return null; }
}

export default function App() {
  const [authState, setAuthState] = useState<"checking" | "needsSetup" | "loggedOut" | "ready">("checking");
  const [currentUser, setCurrentUser] = useState<User | null>(null);

  useEffect(() => {
    (async () => {
      const bootstrap = await api.get<{ needsSetup: boolean }>("/auth/bootstrap-status");
      if (bootstrap.needsSetup) return setAuthState("needsSetup");
      const me = await api.get<{ user: User | null }>("/auth/me");
      if (me.user) {
        setCurrentUser(me.user);
        setAuthState("ready");
      } else {
        setAuthState("loggedOut");
      }
    })().catch(() => setAuthState("loggedOut"));
  }, []);

  async function logout() {
    await api.post("/auth/logout");
    setCurrentUser(null);
    setAuthState("loggedOut");
  }

  // App-wide (not trip-scoped) pages, drawer-grouped separately from TRIP_TABS. Settings is
  // admin-only global config; everyone else manages their own LLM key/budget/prompt in Profile.
  const APP_TABS: Tab[] = currentUser?.role === "admin"
    ? ["Import", "Sharing", "Profile", "Settings"]
    : ["Import", "Sharing", "Profile"];

  const [trips, setTrips] = useState<Trip[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  useEffect(() => {
    if (selectedId == null) return;
    try { sessionStorage.setItem(TRIP_KEY, String(selectedId)); } catch { /* storage blocked */ }
  }, [selectedId]);
  const [detail, setDetail] = useState<TripDetail | null>(null);
  // Tab is deep-linkable via the URL hash (e.g. /#Plan) and kept in sync for reload/PWA re-entry
  const [tab, setTab] = useState<Tab>(() => {
    const h = decodeURIComponent(window.location.hash.slice(1));
    // The Map tab was folded into Places — send old bookmarks/PWA shortcuts there.
    if (h === "Map") return "Places";
    return (TABS as readonly string[]).includes(h) ? (h as Tab) : "Overview";
  });
  useEffect(() => { window.history.replaceState(null, "", `#${tab}`); }, [tab]);
  // A deep link (or a stale hash from before a demotion) could point at a tab this user can't see.
  useEffect(() => {
    if (tab === "Settings" && currentUser?.role !== "admin") setTab("Overview");
  }, [tab, currentUser]);
  const [appConfig, setAppConfig] = useState<AppConfig | null>(null);
  const [planJob, setPlanJob] = useState<PlanJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // index.html already resolved and stamped this before first paint (avoiding a light-mode
  // flash); read it back rather than recomputing, so the two can never disagree.
  const [theme, setTheme] = useState<"light" | "dark">(
    () => (document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light")
  );
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    document.querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", theme === "dark" ? "#0d1220" : "#f6f4ef");
  }, [theme]);
  // Follow the OS while the user hasn't made an explicit choice.
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => {
      if (!localStorage.getItem("theme")) setTheme(e.matches ? "dark" : "light");
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  function toggleTheme() {
    // Persist outside the updater — a setState callback must stay pure (StrictMode runs it twice).
    const next = theme === "dark" ? "light" : "dark";
    localStorage.setItem("theme", next);
    setTheme(next);
  }
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [notifOpen, setNotifOpen] = useState(false);
  const notifRef = useRef<HTMLDivElement>(null);
  const replanTimer = useRef<number | null>(null);
  // Dedupes SSE deliveries (initial-state-on-connect + reconnects) so a dismissed error/refresh
  // doesn't fire again for the same job.
  const handledJobRef = useRef<string | null>(null);

  const loadTrips = useCallback(async () => {
    const t = await api.get<Trip[]>("/trips");
    setTrips(t);
    // Back on the trip from before a reload if it's still listed, else the newest.
    const saved = savedTripId();
    setSelectedId((cur) => cur ?? (t.some((x) => x.id === saved) ? saved : (t[0]?.id ?? null)));
  }, []);

  const loadDetail = useCallback(async () => {
    if (selectedId == null) return setDetail(null);
    setDetail(await api.get<TripDetail>(`/trips/${selectedId}`));
  }, [selectedId]);

  const loadAppConfig = useCallback(async () => {
    setAppConfig(await api.get<AppConfig>("/app-config"));
  }, []);

  const loadNotifications = useCallback(async () => {
    const r = await api.get<{ items: Notification[]; unread: number }>("/notifications");
    setNotifications(r.items);
    setUnreadCount(r.unread);
  }, []);

  // Once the first screen has its data, download the likely next pages in the background.
  useEffect(() => { if (authState === "ready" && detail) warmPages(); }, [authState, detail]);
  useEffect(() => { if (authState === "ready") loadTrips().catch((e) => setError(String(e.message))); }, [loadTrips, authState]);
  useEffect(() => { if (authState === "ready") loadDetail().catch((e) => setError(String(e.message))); }, [loadDetail, authState]);
  useEffect(() => { if (authState === "ready") loadAppConfig().catch(() => {}); }, [loadAppConfig, authState]);
  // Polled rather than pushed — invites are infrequent, not worth an SSE channel just for this.
  useEffect(() => {
    if (authState !== "ready") return;
    loadNotifications().catch(() => {});
    const id = window.setInterval(() => { loadNotifications().catch(() => {}); }, 60000);
    return () => window.clearInterval(id);
  }, [authState, loadNotifications]);

  useEffect(() => {
    function onDocMouseDown(e: MouseEvent) {
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) setNotifOpen(false);
    }
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, []);

  async function toggleNotifications() {
    const opening = !notifOpen;
    setNotifOpen(opening);
    if (opening && unreadCount > 0) {
      await api.post("/notifications/read-all");
      setUnreadCount(0);
    }
  }

  /** A trip shared beyond the owner's own personal room gets a badge in the trip list. */
  function sharedLabel(t: Trip): string | null {
    if (t.room_member_count <= 1) return null;
    return t.room_owner_id !== currentUser?.id
      ? `shared by ${t.room_owner_name || "someone"}`
      : `via ${t.room_name}`;
  }

  /** Call after any mutation: refresh data; the plan-watcher effect below reacts to version drift. */
  const refresh = useCallback(async () => {
    await Promise.all([loadTrips(), loadDetail()]);
  }, [loadTrips, loadDetail]);

  // Only nag about staleness when a plan actually exists — while the user is still
  // collecting legs/places (no plan yet) the first generation is started from the Plan tab.
  const planOutdated =
    !!detail && detail.plan != null && detail.plan.plan_version < detail.trip.plan_version;
  const llmReady = !!currentUser?.llm_api_key;
  const autoReplan = currentUser?.auto_replan === "1";

  // Plan/advisor generation runs as a background job on the server (LLM calls can take minutes on
  // slow/high-end models) — this just kicks it off; the SSE subscription below reports back.
  const generatePlan = useCallback(async () => {
    if (!detail) return;
    setError(null);
    try {
      setPlanJob(await api.post<PlanJob>(`/trips/${detail.trip.id}/generate-plan`));
    } catch (e: any) {
      setError(e.message);
    }
  }, [detail]);

  const reAdvise = useCallback(async () => {
    if (!detail) return;
    setError(null);
    try {
      setPlanJob(await api.post<PlanJob>(`/trips/${detail.trip.id}/advise`));
    } catch (e: any) {
      setError(e.message);
    }
  }, [detail]);

  // Live job updates over Server-Sent Events: the initial event on connect recovers in-progress
  // state after a reload, and later events land the moment the LLM actually replies.
  useEffect(() => {
    setPlanJob(null);
    handledJobRef.current = null;
    if (selectedId == null) return;
    const es = new EventSource(`/api/trips/${selectedId}/events`);
    es.addEventListener("job", (ev: MessageEvent) => {
      const job: PlanJob | null = ev.data ? JSON.parse(ev.data) : null;
      setPlanJob(job);
      if (!job) return;
      const key = `${job.id}:${job.status}`;
      if (handledJobRef.current === key) return;
      handledJobRef.current = key;
      if (job.status === "done") void loadDetail();
      else if (job.status === "error") setError(job.error || "Generation failed.");
    });
    return () => es.close();
  }, [selectedId, loadDetail]);

  const busy = planJob?.status === "running"
    ? (planJob.kind === "advisor" ? "Re-analyzing plan…" : "Generating plan + advisor review…")
    : null;

  // Plan watcher: when the trip data changes (places added on the map, legs edited, …)
  // and auto-replan is on, regenerate the daily schedule after a short quiet period.
  useEffect(() => {
    if (!planOutdated || !autoReplan || !llmReady || busy) return;
    if (replanTimer.current) window.clearTimeout(replanTimer.current);
    replanTimer.current = window.setTimeout(() => { void generatePlan(); }, 4000);
    return () => { if (replanTimer.current) window.clearTimeout(replanTimer.current); };
  }, [planOutdated, autoReplan, llmReady, busy, detail?.trip.plan_version, generatePlan]);

  async function createTrip() {
    const name = window.prompt("Trip name?");
    if (!name) return;
    const t = await api.post<Trip>("/trips", { name });
    await loadTrips();
    setSelectedId(t.id);
    setTab("Overview");
  }

  async function deleteTrip(id: number) {
    if (!window.confirm("Delete this trip and everything in it?")) return;
    await api.del(`/trips/${id}`);
    setSelectedId(null);
    await loadTrips();
  }

  if (authState === "checking") return null;
  if (authState === "needsSetup") {
    return <SetupAdminForm onDone={(user) => { setCurrentUser(user); setAuthState("ready"); }} />;
  }
  if (authState === "loggedOut") {
    return <AuthGate onLogin={(user) => { setCurrentUser(user); setAuthState("ready"); }} />;
  }

  return (
    <div className="app">
      <aside className="sidebar">
        {/* Mobile top bar shows where you are (trip › page); the brand lives in the drawer */}
        <div className="crumb" dir="auto">
          {detail && !APP_TABS.includes(tab)
            ? <>{detail.trip.name} <span className="crumb-sep">›</span> {tab}</>
            : tab}
        </div>
        <div className="sidebar-tools">
        <button
          className="theme-toggle" onClick={toggleTheme}
          title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
        >{theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}</button>
        <div className="notif-wrap" ref={notifRef}>
          <button className="notif-bell" aria-label="Notifications" onClick={toggleNotifications}>
            {/* .ringing swings the bell while anything is unread (see styles.css) */}
            <Bell size={16} className={unreadCount > 0 ? "ringing" : ""} />
            {unreadCount > 0 && <span className="notif-badge">{unreadCount}</span>}
          </button>
          {notifOpen && (
            <div className="notif-panel">
              <div className="notif-panel-head">Notifications</div>
              {notifications.length === 0 ? (
                <p className="hint" style={{ padding: "4px 12px 10px" }}>No notifications yet.</p>
              ) : (
                <ul className="notif-list">
                  {notifications.map((n) => (
                    <li key={n.id} className={n.read_at ? "" : "unread"}>
                      <div dir="auto">{n.message}</div>
                      <div className="hint">{new Date(n.created_at).toLocaleString()}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
        </div>
        <h1><Compass size={18} className="brand-mark" /> TripPlanner</h1>
        <button className="primary btn-icon" onClick={createTrip}><Plus size={15} /> New trip</button>
        <ul className="trip-list">
          {trips.map((t) => (
            <li key={t.id} className={t.id === selectedId ? "active" : ""}>
              <button className="trip-name" onClick={() => setSelectedId(t.id)} dir="auto">
                <span className="trip-name-row">
                  <span
                    className={`stage-dot ${t.stage === "planned" ? "planned" : ""}`}
                    title={t.stage === "planned" ? "Plan generated" : "Collecting places"}
                  />
                  <span className="trip-name-text" title={t.name}>{t.name}</span>
                </span>
                {sharedLabel(t) && (
                  <span className="trip-shared-badge" title={sharedLabel(t)!}>{sharedLabel(t)}</span>
                )}
              </button>
              <button className="trip-del" title="Delete trip" aria-label={`Delete ${t.name}`}
                onClick={() => deleteTrip(t.id)}><Trash2 size={14} /></button>
            </li>
          ))}
        </ul>
        <div className="sidebar-footer">
          <nav className="sidebar-app-nav">
            {APP_TABS.map((t) => (
              <button key={t} className={t === tab ? "active" : ""}
                onPointerDown={() => preloadPage(t)} onClick={() => setTab(t)}>{t}</button>
            ))}
          </nav>
          {!llmReady && (
            <p className="hint icon-line">
              <TriangleAlert size={13} /> No LLM key set — plan generation disabled. Add one in Profile.
            </p>
          )}
          <div className="sidebar-user">
            <span className="hint grow" dir="auto" title={currentUser?.email}>
              {currentUser?.display_name || currentUser?.email}
            </span>
            <button className="sidebar-logout" title="Log out" aria-label="Log out" onClick={logout}>
              <LogOut size={16} />
            </button>
          </div>
        </div>
      </aside>

      {menuOpen && (
        <div className="drawer-overlay" onClick={() => setMenuOpen(false)}>
          <nav className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <button className="drawer-back" aria-label="Close menu" onClick={() => setMenuOpen(false)}>
                <ArrowLeft size={17} />
              </button>
              <h1><Compass size={18} className="brand-mark" /> TripPlanner</h1>
            </div>
            <h4>Pages</h4>
            {TRIP_TABS.map((t) => (
              <button key={t} className={t === tab ? "drawer-item active" : "drawer-item"}
                onPointerDown={() => preloadPage(t)} onClick={() => { setTab(t); setMenuOpen(false); }}>{t}</button>
            ))}
            <h4>Trips</h4>
            {trips.map((t) => (
              <div className="drawer-trip" key={t.id}>
                <button className={t.id === selectedId ? "drawer-item active" : "drawer-item"} dir="auto"
                  onClick={() => { setSelectedId(t.id); setMenuOpen(false); }}>
                  <span className="trip-name-row">
                    <span
                      className={`stage-dot ${t.stage === "planned" ? "planned" : ""}`}
                      title={t.stage === "planned" ? "Plan generated" : "Collecting places"}
                    />
                    <span className="trip-name-text" title={t.name}>{t.name}</span>
                  </span>
                  {sharedLabel(t) && (
                    <span className="trip-shared-badge" title={sharedLabel(t)!}>{sharedLabel(t)}</span>
                  )}
                </button>
                <button className="trip-del" title="Delete trip" aria-label={`Delete ${t.name}`}
                  onClick={() => deleteTrip(t.id)}><Trash2 size={14} /></button>
              </div>
            ))}
            <button className="drawer-item" onClick={() => { setMenuOpen(false); void createTrip(); }}>
              <Plus size={16} /> New trip
            </button>
            <div className="drawer-app">
              <h4>App</h4>
              {APP_TABS.map((t) => (
                <button key={t} className={t === tab ? "drawer-item active" : "drawer-item"}
                  onPointerDown={() => preloadPage(t)} onClick={() => { setTab(t); setMenuOpen(false); }}>{t}</button>
              ))}
              <div className="sidebar-user drawer-user">
                <span className="hint grow" dir="auto" title={currentUser?.email}>
                  {currentUser?.display_name || currentUser?.email}
                </span>
                <button className="sidebar-logout" title="Log out" aria-label="Log out"
                  onClick={() => { setMenuOpen(false); void logout(); }}>
                  <LogOut size={16} />
                </button>
              </div>
            </div>
          </nav>
        </div>
      )}

      <main className="main">
        {/* On every page button, the page's code starts downloading on touch-down, before the
            tap completes (preloadPage). */}
        <nav className="tabs">
          {TRIP_TABS.map((t) => (
            <button key={t} className={t === tab ? "tab active" : "tab"}
              onPointerDown={() => preloadPage(t)} onClick={() => setTab(t)}>{t}</button>
          ))}
        </nav>

        {error && (
          <div className="banner error icon-line" onClick={() => setError(null)}>
            <TriangleAlert size={14} /> <span className="grow">{error}</span> <X size={14} />
          </div>
        )}
        {busy && (
          <div className="banner busy icon-line">
            <Hourglass size={14} className="spin-slow" /> {busy}
          </div>
        )}
        {planOutdated && !busy && detail && !APP_TABS.includes(tab) && (
          <div className="banner warn">
            Plan is out of date with your latest changes.
            {llmReady
              ? autoReplan
                ? " Auto re-planning shortly…"
                : <button className="inline" onClick={generatePlan}>Regenerate now</button>
              : " Add an LLM key in Profile to generate it."}
          </div>
        )}

        {/* Keyed by page and trip, so moving away from a page that crashed clears the error.
            Every page but Overview downloads on first use; a page whose file can't be fetched
            throws into this boundary, so the navigation stays usable. */}
        <ErrorBoundary key={`${tab}:${selectedId ?? ""}`} onReset={() => setTab("Overview")}>
        <Suspense fallback={<PageLoading page={tab} />}>
        {tab === "Import" ? (
          <ImportTab
            trips={trips} selectedId={selectedId} llmReady={llmReady} refresh={refresh}
            onImported={async (tripId) => { await loadTrips(); setSelectedId(tripId); setTab("Overview"); }}
          />
        ) : tab === "Sharing" ? (
          <RoomsTab currentUser={currentUser!} />
        ) : tab === "Profile" ? (
          <ProfileTab currentUser={currentUser!} onUserUpdate={setCurrentUser} logout={logout} />
        ) : tab === "Settings" ? (
          <SettingsTab currentUser={currentUser!} />
        ) : !detail ? (
          <p className="hint pad">Select or create a trip.</p>
        ) : tab === "Overview" ? (
          // key: remount per trip so form state seeded from the trip doesn't survive a trip switch
          <OverviewTab key={detail.trip.id} detail={detail} refresh={refresh} onOpenPlan={() => setTab("Plan")} />
        ) : tab === "Places" ? (
          <PlacesTab detail={detail} refresh={refresh} gmapsKey={appConfig?.google_maps_api_key || null}
            llmReady={llmReady} generatePlan={generatePlan} theme={theme} />
        ) : tab === "Plan" ? (
          <PlanTab key={detail.trip.id} detail={detail} refresh={refresh} llmReady={llmReady}
            generatePlan={generatePlan} reAdvise={reAdvise} planJob={planJob} busy={!!busy}
            gmapsKey={appConfig?.google_maps_api_key || null} theme={theme} />
        ) : tab === "Todos" ? (
          <TodosTab detail={detail} refresh={refresh} />
        ) : tab === "Expenses" ? (
          <ExpensesTab key={detail.trip.id} detail={detail} refresh={refresh} homeCurrency={currentUser?.home_currency || null} />
        ) : (
          <BookingsTab key={detail.trip.id} detail={detail} refresh={refresh} homeCurrency={currentUser?.home_currency || null} />
        )}
        </Suspense>
        </ErrorBoundary>
      </main>

      <nav className="bottom-tabs" aria-label="Pages">
        {THUMB_TABS.map(({ tab: t, Icon }) => (
          <button key={t} className={t === tab ? "active" : ""} aria-current={t === tab ? "page" : undefined}
            onPointerDown={() => preloadPage(t)} onClick={() => setTab(t)}>
            <Icon size={20} /><span>{t}</span>
          </button>
        ))}
        <button className={menuOpen || !THUMB_TABS.some((x) => x.tab === tab) ? "active" : ""}
          aria-label="More: other pages and trips" onClick={() => setMenuOpen(true)}>
          <Ellipsis size={20} /><span>More</span>
        </button>
      </nav>
    </div>
  );
}
