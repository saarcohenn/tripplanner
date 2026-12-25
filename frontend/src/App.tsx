import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft, Bell, CalendarDays, CloudOff, Compass, Ellipsis, Hourglass, House, LogOut, MapPin, Moon, Plus, Sun,
  Trash2, TriangleAlert, Wallet, X,
} from "lucide-react";
import { api, lastChange, newSession, onUnauthorized, quietly, thisSession, type ReadOpts } from "./api";
import { clearOfflineCopy, connection, OfflineError, probeServer, readOnly, useConnection } from "./connection";
import { useDialog, useEscape } from "./popups";
import { forgetForms } from "./forms";
import { mayReplan } from "./plan";
import { planStore, plans, usePlan } from "./planStore";
import type { AppConfig, Notification, PlanJob, Trip, TripDetail, User } from "./types";
import OverviewTab from "./components/OverviewTab";
import {
  BookingsTab, ExpensesTab, ImportTab, PlacesTab, PlanTab, ProfileTab, RoomsTab, SettingsTab, TodosTab,
  preloadPage, warmOfflineCopy, warmPages,
} from "./pages";
import { noMapsAnswer, setMapsKey } from "./mapLibrary";
import PageLoading from "./components/PageLoading";
import SetupAdminForm from "./components/SetupAdminForm";
import AuthGate from "./components/AuthGate";
import ErrorBoundary from "./components/ErrorBoundary";
import OfflineBanner, { Said } from "./components/OfflineBanner";

const TABS = ["Overview", "Places", "Plan", "Todos", "Bookings", "Expenses", "Import", "Sharing", "Profile", "Settings"] as const;
type Tab = (typeof TABS)[number];
/** Pages scoped to the selected trip vs. app-wide pages (drawer groups them separately). */
const TRIP_TABS: Tab[] = ["Overview", "Places", "Plan", "Todos", "Bookings", "Expenses"];
/**
 * The pages that open offline, read-only: they render from nothing but the copy of the trip the
 * service worker keeps (Plan's code is kept too, OFFLINE_PAGES in pages.ts). Every other page
 * needs the server (NeedsConnection below).
 */
const OFFLINE_TABS: Tab[] = ["Overview", "Plan"];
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
// Offline, only Plan's: any other page would only say it needs a connection.
const startTab = window.location.hash.slice(1);
if (navigator.onLine !== false || startTab === "Plan") preloadPage(startTab === "Map" ? "Places" : startTab);

// The trip on screen survives a reload and a relaunch: a page whose code a deploy renamed reloads
// the app once (lazyPage.tsx), so does the notice's Reload button, and an offline launch reopens
// the trip whose copy the service worker kept (the one that was open). The hash keeps only the
// page. Stored as "<user id>:<trip id>" twice: for this tab (sessionStorage), so a reload reopens
// its own trip even after another tab or window opened a different one, and for a launch or a
// new tab (localStorage). Both are forgotten with the copy, so another account signing in on this
// phone starts on its own newest trip.
const TRIP_KEY = "tripId";
const TRIP_STORES = ["sessionStorage", "localStorage"] as const;
/** This user's remembered trips: this tab's first, then the one a launch opens. */
function savedTrips(userId: number | undefined): number[] {
  const out: number[] = [];
  for (const store of TRIP_STORES) {
    try {
      const [owner, trip] = (window[store].getItem(TRIP_KEY) || "").split(":").map(Number);
      if (userId != null && owner === userId && trip) out.push(trip);
    } catch { /* storage blocked */ }
  }
  return out;
}
function rememberTrip(userId: number, tripId: number) {
  for (const store of TRIP_STORES) {
    try { window[store].setItem(TRIP_KEY, `${userId}:${tripId}`); } catch { /* storage blocked */ }
  }
}
/** Forgets the remembered trip in both places, or only where `drop` says so. */
function forgetTrip(drop: (owner: number, trip: number) => boolean = () => true) {
  for (const store of TRIP_STORES) {
    try {
      const [owner, trip] = (window[store].getItem(TRIP_KEY) || "").split(":").map(Number);
      if (drop(owner, trip)) window[store].removeItem(TRIP_KEY);
    } catch { /* storage blocked */ }
  }
}

/** Whether two answers for who is signed in say the same thing (every read parses a new object). */
function sameUser(a: User | null, b: User): boolean {
  return !!a && Object.keys({ ...a, ...b }).every((k) => a[k as keyof User] === b[k as keyof User]);
}

/**
 * In front of every page, decided as the page is entered (the error boundary around it is keyed by
 * page and trip, so this mounts afresh each time). A page that needs the server isn't rendered
 * while the copy is on screen, so it requests neither its code nor its data: offline, it says it
 * needs a connection; online, it waits for the live answers, then opens. An open page stays open
 * whatever the connection does next, so a dropped signal never throws away an expense half typed.
 * A page still downloading its code isn't open yet (Suspense keeps none of its state): if the
 * download fails for want of a connection, it says it needs one, the same way.
 */
function NeedsConnection({ page, offlineOk, children }: { page: Tab; offlineOk: boolean; children: ReactNode }) {
  const conn = useConnection();
  const ro = readOnly(conn);
  const [open, setOpen] = useState(() => offlineOk || !ro);
  if (!open && !ro) {
    // A fresh download: an attempt that failed while away stays failed until something asks again.
    preloadPage(page);
    setOpen(true);
  }
  if (open || !ro) return <>{children}</>;
  if (!conn.offline) return <PageLoading page={page} />;
  return (
    <div className="pad narrow">
      <p className="hint icon-line">
        <CloudOff size={14} aria-hidden="true" /> {page} needs {conn.status == null ? "a connection. Overview and Plan work offline." : "the server. Overview and Plan work without it."}
      </p>
    </div>
  );
}

/** Leaving Plan, or its trip, doesn't wait for the last save: when that one can't go through, this says so. */
function UnsavedPlan({ tripId, name, onOpen }: { tripId: number; /** Left out for the open trip. */ name?: string; onOpen: () => void }) {
  const { error, held } = usePlan(tripId);
  if (!error && Object.keys(held).length === 0) return null;
  return (
    <div className="banner warn icon-line">
      <TriangleAlert size={14} /> <Said>Your last change to the plan{name && <> of <bdi>{name}</bdi></>} isn't saved yet.</Said>
      <button className="inline nowrap" onClick={onOpen}>Open Plan</button>
    </div>
  );
}

/** Above the page until it's tapped. */
function WentWrong({ what, onClose }: { what: string; onClose: () => void }) {
  return (
    <div className="banner error icon-line" onClick={onClose}>
      <TriangleAlert size={14} /> <Said>{what}</Said> <X size={14} />
    </div>
  );
}

export default function App() {
  const [authState, setAuthState] = useState<"checking" | "needsSetup" | "loggedOut" | "ready">("checking");
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const userId = currentUser?.id;
  const conn = useConnection();
  const ro = readOnly(conn);
  // Controls that need the server stay where they are, marked unavailable, and a tap explains
  // (connection.blocked(), shown in the offline notice).
  const unavailable = (c: boolean) => (c ? " unavailable" : "");

  // App-wide (not trip-scoped) pages, drawer-grouped separately from TRIP_TABS. Settings is
  // admin-only global config; everyone else manages their own LLM key/budget/prompt in Profile.
  const APP_TABS: Tab[] = currentUser?.role === "admin"
    ? ["Import", "Sharing", "Profile", "Settings"]
    : ["Import", "Sharing", "Profile"];

  const [trips, setTrips] = useState<Trip[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<TripDetail | null>(null);
  const openTripId = detail?.trip.id;
  // Remembered once the trip is on screen, not when it's picked: a trip picked offline that has no
  // copy would otherwise be what every later offline launch opened, instead of the one that's kept.
  useEffect(() => {
    if (openTripId != null && userId != null) rememberTrip(userId, openTripId);
  }, [openTripId, userId]);
  // The trip picked now, for dropping the reply to a read of one picked before it: a slow read (a
  // catch-up's, on a weak signal) used to put the previous trip back on screen, editable. Reads
  // still out are woken the moment another trip is picked (repicked), so none is waited for.
  const pickedRef = useRef<number | null>(null);
  const repicked = useRef(new Set<() => void>());
  useLayoutEffect(() => {
    pickedRef.current = selectedId;
    for (const wake of [...repicked.current]) wake();
  }, [selectedId]);
  // Tab is deep-linkable via the URL hash (e.g. /#Plan) and kept in sync for reload/PWA re-entry
  const [tab, setTab] = useState<Tab>(() => {
    const h = window.location.hash.slice(1); // not decoded, as above: "#%" took the whole app down
    // The Map tab was folded into Places — send old bookmarks/PWA shortcuts there.
    if (h === "Map") return "Places";
    return (TABS as readonly string[]).includes(h) ? (h as Tab) : "Overview";
  });
  useEffect(() => { window.history.replaceState(null, "", `#${tab}`); }, [tab]);
  // A deep link (or a stale hash from before a demotion) could point at a tab this user can't see.
  // Decided once it's known who that is: a reload used to throw the admin out of Settings as well.
  useEffect(() => {
    if (tab === "Settings" && currentUser && currentUser.role !== "admin") setTab("Overview");
  }, [tab, currentUser]);
  const [appConfig, setAppConfig] = useState<AppConfig | null>(null);
  const [planJob, setPlanJob] = useState<PlanJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What TripPlanner said no to. It's about what was just done, so it goes with the page, and with the
  // next change that works.
  const [refusal, setRefusal] = useState<string | null>(null);
  const refusedAt = useRef(0);
  useLayoutEffect(() => setRefusal(null), [userId, selectedId, tab]);
  const [menuOpen, setMenuOpen] = useState(false);
  const drawerRef = useDialog<HTMLDivElement>(menuOpen, () => setMenuOpen(false));
  // The phone's menu, with a trip's bin in it, covers the notice that says why nothing changed.
  useEffect(() => setMenuOpen(false), [conn.nudge, conn.unsure]);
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
  const bellRef = useRef<HTMLButtonElement>(null);
  useEscape(notifOpen, () => setNotifOpen(false), bellRef);
  const replanTimer = useRef<number | null>(null);
  // Dedupes SSE deliveries (initial-state-on-connect + reconnects) so a dismissed error/refresh
  // doesn't fire again for the same job.
  const handledJobRef = useRef<string | null>(null);

  // Two reads of one thing can be out at once, and the older one's answer can come last: late, it would put
  // back what a save has replaced since. So they're numbered as they're sent, and nothing asked for before
  // what's on screen (`list`, `trip`) replaces it.
  const order = useRef({ sent: 0, list: 0, trip: 0 });
  // The loaders resolve to whether their answer was live (false: it came from the copy).
  const loadTrips = useCallback(async (opts?: ReadOpts) => {
    const no = ++order.current.sent;
    const { data: t, savedAt } = await api.read<Trip[]>("/trips", { ...opts, shows: "list" });
    if (no < order.current.list) return savedAt == null;
    if (savedAt == null) order.current.list = no;
    setTrips(t);
    // Back on the trip from before a reload or relaunch if it's still listed, else the newest.
    const saved = savedTrips(userId).find((id) => t.some((x) => x.id === id));
    setSelectedId((cur) => cur ?? saved ?? t[0]?.id ?? null);
    return savedAt == null;
  }, [userId]);

  // Lost, a read nobody asked for leaves something old on screen without a sign of it. `lost` is the number of
  // the newest one: it's asked for again with the tries below, until one sent after it gets through.
  const [lost, setLost] = useState(0);
  const behind = lost > 0;
  /** What reads sent from now on have to say about that. */
  const reading = useCallback(() => {
    const no = ++order.current.sent;
    return {
      gotThrough: () => setLost((l) => (l > no ? l : 0)),
      gotLost: () => setLost((l) => Math.max(l, no)),
    };
  }, []);
  /** The trip list, after a change to it. */
  const rereadTrips = useCallback(async () => {
    const { gotLost } = reading();
    await quietly(loadTrips).catch((e) => { gotLost(); throw e; });
  }, [loadTrips, reading]);

  // A trip that couldn't be opened for want of a connection and isn't in the copy either (only
  // trips opened with signal are kept), so the page can say that rather than "select a trip".
  const [unkeptTrip, setUnkeptTrip] = useState<number | null>(null);
  /**
   * Reads the open trip. true: a live answer, or nothing to wait for (no trip open, or it's
   * gone: 403/404); false: the copy; null: not shown, because another trip was picked before it
   * came back (even if this one was picked again since) or before it was sent. Any other
   * failure rejects.
   */
  const loadDetail = useCallback(async (opts?: ReadOpts): Promise<boolean | null> => {
    if (selectedId == null) { setDetail(null); return true; }
    // Another trip was picked while this read was out: its answer is old news. It isn't shown and
    // isn't waited for (a catch-up kept edits off until a slow read of the trip it had left came
    // back), and how it ends changes nothing either: failing late, it put the app back offline
    // over the live trip on screen. The request itself goes on, so the worker still keeps that
    // trip's copy fresh. A read sent after the pick (say a refresh from the page that was left)
    // isn't shown either, but how it ends still counts: it's newer news about the connection than
    // the picked trip's answer.
    let abandoned = false;
    const no = ++order.current.sent;
    const letGo = () => abandoned || !!opts?.abandoned?.();
    const dropped = () => letGo() || pickedRef.current !== selectedId;
    let wake = () => {};
    const switched = new Promise<null>((resolve) => { wake = () => { abandoned = true; resolve(null); }; });
    const read = api.read<TripDetail>(`/trips/${selectedId}`, { ...opts, shows: "trip", abandoned: letGo });
    repicked.current.add(wake);
    try {
      const answer = await Promise.race([read, switched]);
      if (answer === null || dropped()) { abandoned = true; read.catch(() => {}); return null; }
      const { data, savedAt } = answer;
      // First, so the plan is the live one by the time anything can be edited (connection.fresh()). It
      // knows an older one by itself.
      planStore(selectedId).adopt(data.plan ?? null);
      if (no < order.current.trip) return savedAt == null;
      if (savedAt == null) order.current.trip = no;
      setDetail(data);
      setUnkeptTrip(null);
      return savedAt == null;
    } catch (e) {
      if (dropped()) return null;
      if (opts?.background && e instanceof OfflineError) throw e; // nobody asked: the screen stays as it is
      // Never another trip's details under this one's name (one switched to offline, not kept).
      setDetail((d) => (d && d.trip.id !== selectedId ? null : d));
      if (e instanceof OfflineError) {
        setUnkeptTrip(selectedId);
        connection.tripNotKept();
      }
      const status = (e as { status?: number }).status;
      if (status !== 404 && status !== 403) throw e;
      // Deleted, or no longer shared with you (say while the copy was on screen): that's the live
      // answer, so catching up isn't left waiting on it. Off the screen and out of the next launch;
      // the live trip list decides what opens instead, never this trip again.
      setDetail(null);
      forgetTrip((_, trip) => trip === selectedId);
      planStore(selectedId).discard(); // a change to its plan can't be saved any more, so nothing waits for that
      setError("That trip was deleted or is no longer shared with you.");
      setSelectedId(null);
      await rereadTrips().catch(() => {});
      setSelectedId((cur) => (cur === selectedId ? null : cur));
      return true;
    } finally {
      repicked.current.delete(wake);
    }
  }, [selectedId, rereadTrips]);
  const latestLoadDetail = useRef(loadDetail);
  useLayoutEffect(() => { latestLoadDetail.current = loadDetail; }, [loadDetail]);

  // The maps wait for this answer to know which library to fetch. Without one they use
  // OpenStreetMap; offline there's no map to draw, and catching up asks again.
  const loadAppConfig = useCallback(async () => {
    try {
      const config = await api.get<AppConfig>("/app-config", { background: true });
      setAppConfig(config);
      setMapsKey(config.google_maps_api_key || null);
    } catch { if (!connection.get().offline) noMapsAnswer(); }
  }, []);

  const loadNotifications = useCallback(async () => {
    const r = await api.get<{ items: Notification[]; unread: number }>("/notifications", { background: true });
    setNotifications(r.items);
    setUnreadCount(r.unread);
  }, []);

  // Offline is a state the offline notice shows, not an error for the red banner. Nor is a 401: the login screen
  // comes by itself, or it's about whoever was signed in here before.
  const showError = (e: unknown) => {
    if (!(e instanceof OfflineError) && (e as { status?: number }).status !== 401) setError(String((e as Error).message));
  };
  // The first loads count as app start (ReadOpts.boot): on a weak signal they show the copy.
  useEffect(() => { if (authState === "ready") loadTrips({ boot: true }).catch(showError); }, [loadTrips, authState]);
  useEffect(() => { if (authState === "ready") loadDetail({ boot: true }).catch(showError); }, [loadDetail, authState]);
  useEffect(() => { if (authState === "ready") void loadAppConfig(); }, [loadAppConfig, authState]);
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
    // Offline, opening the bell marks nothing read (the count was the last one known).
    if (opening && unreadCount > 0 && !connection.get().offline) {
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

  /** Reads what's on screen again when nobody asked for that, so losing it doesn't lock the page in use. */
  const refreshQuietly = useCallback(async () => {
    const { gotThrough, gotLost } = reading();
    await quietly((opts) => Promise.all([loadTrips(opts), loadDetail(opts)])).then(gotThrough, (e) => { gotLost(); throw e; });
  }, [loadTrips, loadDetail, reading]);

  /** Call after any mutation: refresh data; the plan-watcher effect below reacts to version drift. */
  const refresh = useCallback(async () => {
    // Not with one that was already on its way: a tap out of a field onto a box saves both, and the one that
    // worked wiped away at once why the other hadn't.
    if (lastChange() > refusedAt.current) setRefusal(null);
    try {
      await refreshQuietly();
    } catch (e) {
      if (e instanceof OfflineError) throw e;
      // The change was saved, only the read after it went wrong: that isn't a refusal, so it isn't passed on as one.
      showError(e);
      throw new Error((e as Error).message);
    }
  }, [refreshQuietly]);

  // Plan saves outlive the page they were made on (planStore.ts), so reading the trip again after
  // one happens here. A trip left meanwhile is read only for its copy, kept for the road.
  useLayoutEffect(() => {
    plans.onReread((tripId, saved) => (
      tripId !== pickedRef.current ? api.get(`/trips/${tripId}`, { background: true }) : saved ? refreshQuietly() : quietly(loadDetail)
    ));
  }, [refreshQuietly, loadDetail]);

  // A change TripPlanner itself turned down. Most save handlers don't catch their own errors, so somebody
  // with view-only access, or on something just deleted, was told nothing and took it for saved. (One
  // that never reached TripPlanner is the offline notice's: main.tsx.)
  useEffect(() => {
    const refused = ({ reason }: PromiseRejectionEvent) => {
      const { status, message } = (reason ?? {}) as { status?: number; message?: string };
      if (!status || status === 401) return; // a crash, or the session ended: each has its own way
      setMenuOpen(false); // it covers this too
      refusedAt.current = Date.now();
      setRefusal(message === "not found" ? "That was deleted in the meantime, so nothing was saved."
        : status !== 500 && message ? message : "That didn't work. Try again.");
      if (status === 403 || status === 404) refreshQuietly().catch(() => {}); // what's still there, and still yours
    };
    window.addEventListener("unhandledrejection", refused);
    return () => window.removeEventListener("unhandledrejection", refused);
  }, [refreshQuietly]);

  // Set when the sign-in check failed for want of a connection (and with no copy to open instead).
  const bootFailedOffline = useRef(false);
  /** The login screen's form is on its way. */
  const loggingIn = useRef(false);
  /** The catch-ups that still wait for an answer. */
  const runs = useRef(new Set<AbortController>());

  /** The session is over (logout, a 401, a signed-out /auth/me): nothing of it stays on the phone. */
  const signedOut = useCallback(async () => {
    // A late answer to something asked for before this would put this account back on screen.
    order.current.list = order.current.trip = ++order.current.sent;
    newSession();
    runs.current.forEach((r) => r.abort());
    setLost(0);
    forgetTrip();
    forgetForms();
    await clearOfflineCopy();
    connection.fresh(); // the copy is gone: the next session must not open read-only "updating"
    bootFailedOffline.current = false;
    // Held in memory too: the next account to sign in must not see this one's trip while its own loads.
    plans.clear();
    setTrips([]);
    setSelectedId(null);
    setDetail(null);
    setNotifications([]);
    setUnreadCount(0);
    setCurrentUser(null);
    setError(null);
    setAuthState("loggedOut");
  }, []);
  useEffect(() => onUnauthorized(() => { void signedOut(); }), [signedOut]);

  /** A new session (login, or the first admin set up): the copy was the previous session's. */
  const signedIn = useCallback(async (user: User) => {
    newSession();
    bootFailedOffline.current = false;
    forgetTrip();
    await clearOfflineCopy();
    connection.fresh();
    setCurrentUser(user);
    setAuthState("ready");
  }, []);

  // Who is signed in. Offline, the service worker answers from its copy (which keeps only who you
  // are), so the installed app opens on the trip instead of the login screen. That user is on screen
  // only while the app is read-only, where Profile doesn't open, until catching up reads the real
  // one. With no copy, it's the login screen, and catching up checks again once the connection is back.
  // Somebody tapping "Log in" there is often how the app notices that it is. From then on it's the log-in
  // that counts: the check's answer, late or in between, put them back on the login screen.
  const checkSession = useCallback(async () => {
    const mine = thisSession();
    const late = () => loggingIn.current || mine !== thisSession();
    try {
      const bootstrap = await api.get<{ needsSetup: boolean }>("/auth/bootstrap-status", { boot: true });
      if (late()) return;
      if (bootstrap.needsSetup) return setAuthState("needsSetup");
      const me = await api.get<{ user: User | null }>("/auth/me", { boot: true });
      if (late()) return;
      bootFailedOffline.current = false;
      if (!me.user) return void signedOut();
      const id = me.user.id;
      forgetTrip((owner) => owner !== id); // kept by another account
      setCurrentUser(me.user);
      setAuthState("ready");
    } catch (e) {
      if (late()) return;
      bootFailedOffline.current = e instanceof OfflineError;
      setAuthState("loggedOut");
    }
  }, [signedOut]);
  useEffect(() => { void checkSession(); }, [checkSession]);
  /** The login screen's form goes out, or has been answered. If it didn't sign anybody in, the check it held up is due. */
  const loginSent = (out: boolean) => {
    loggingIn.current = out;
    if (!out && bootFailedOffline.current && !connection.get().offline) void checkSession();
  };

  // The session lives on the server, so only the server can end it: offline, logging out would
  // look done and then quietly come back on the next load with signal. Asked first, since the
  // signal may have gone without the app noticing yet: refused then, the session and the copy stay.
  async function logout() {
    if (connection.get().offline || !(await probeServer())) return connection.blocked();
    // A change to the plan that isn't saved goes with the session, so that is said first.
    if (!(await plans.settled())
      && !window.confirm("Your last change to the plan isn't saved yet, and logging out loses it. Log out anyway?")) return;
    await api.post("/auth/logout");
    await signedOut();
  }

  // Back online, or Retry with the copy still on screen: read again everything the copy stood in
  // for. Only when who is signed in, the trip list and the open trip all come back live is nothing
  // on screen a copy any more (connection.fresh()), and Plan and Overview take edits again. One
  // run at a time; a failed one waits for the next try.
  // fresh() waits for the live answers to be on screen (the effect below): the store updates
  // synchronously, ahead of them, so calling it here would render the copy with edits back on.
  const [caughtUp, setCaughtUp] = useState(0);
  useEffect(() => { if (caughtUp) connection.fresh(); }, [caughtUp]);
  const catching = useRef<Promise<void> | null>(null);
  const catchUp = useCallback((): Promise<void> => {
    if (catching.current) return catching.current;
    // One read that never gets its answer held up every later try, and with them all editing: after 15 s
    // the next try starts afresh. This one still counts if it comes through after all, within a minute and before
    // a later one: from then on how it ends says nothing any more (failing, it put the app back offline).
    const longEnough = new Promise<void>((r) => window.setTimeout(r, 15_000));
    const out = new AbortController();
    const opts: ReadOpts = { signal: out.signal, abandoned: () => out.signal.aborted };
    runs.current.add(out);
    const end = window.setTimeout(() => out.abort(), 60_000);
    const run = Promise.race([longEnough, (async () => {
      if (authState === "ready") {
        const { gotThrough, gotLost } = reading();
        gotLost(); // until it has come through
        const [me, tripsLive, tripLive] = await Promise.all([
          api.read<{ user: User | null }>("/auth/me", opts), loadTrips(opts), loadDetail(opts),
        ]);
        if (out.signal.aborted) return;
        if (!me.data.user) return void (await signedOut()); // the session ended while away
        // Who is signed in comes only from a live answer: the copy keeps none of the LLM settings,
        // and an open Profile would show its blanks and save them over the real ones. And only
        // when it changed: every read is a new object, and Profile refills its form from a new user.
        const live = me.savedAt == null ? me.data.user : null;
        if (live) setCurrentUser((cur) => (sameUser(cur, live) ? cur : live));
        // Another trip was picked while this ran, so that read was let go (null): read the one on
        // screen, even when it's the trip this began with, picked away from and back to. Again if
        // that read is let go too (another pick while it was out), a few times at most.
        let openLive = pickedRef.current === selectedId ? tripLive : null;
        for (let tries = 0; openLive === null && tries < 3; tries++) openLive = await latestLoadDetail.current(opts);
        if (live && tripsLive && openLive) {
          runs.current.forEach((r) => { if (r !== out) r.abort(); });
          gotThrough();
          setCaughtUp((n) => n + 1);
        }
        loadNotifications().catch(() => {});
        void loadAppConfig();
      } else if (authState === "loggedOut" && bootFailedOffline.current && !loggingIn.current) {
        await checkSession();
      }
    })().finally(() => { window.clearTimeout(end); runs.current.delete(out); })])
      .catch(() => { /* not back yet, or the server erred: the next try */ })
      .finally(() => { catching.current = null; });
    catching.current = run;
    return run;
  }, [authState, selectedId, loadTrips, loadDetail, reading, loadNotifications, loadAppConfig, signedOut, checkSession]);

  // Every way back from offline catches up, not only Retry: an answer from the server (the probe,
  // or any request) clears `offline`, and this notices.
  const wasOffline = useRef(false);
  useEffect(() => {
    const was = wasOffline.current;
    wasOffline.current = conn.offline;
    if (was && !conn.offline) void catchUp();
  }, [conn.offline, catchUp]);

  /** Retry: is TripPlanner there? Online already but still on the copy, or on something old, it catches up too. */
  const asking = useRef<Promise<void> | null>(null); // one at a time: a read that hangs may take longer than the next try
  const retryNow = useCallback(async () => {
    if (!(await probeServer())) return;
    if (connection.get().copyFrom != null) await catchUp();
    else if (behind) {
      await (catching.current ?? (asking.current ??= refreshQuietly().catch(() => {}).finally(() => { asking.current = null; })));
    }
  }, [catchUp, behind, refreshQuietly]);
  // While away, try on our own: every 20 s, when the phone says it's back online, and when the app
  // comes back to the front (an installed iPhone app has no reload). navigator.onLine is a hint.
  const away = conn.offline || conn.copyFrom != null || (behind && authState === "ready");
  useEffect(() => {
    if (!away || authState === "checking") return;
    const retry = () => { void retryNow(); };
    const onVisible = () => { if (document.visibilityState === "visible") retry(); };
    const id = window.setInterval(retry, 20_000);
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [away, authState, retryNow]);

  // Back after half a minute or more in the background: the trip may have moved on. The event stream
  // says so about the plan, but only once the phone has noticed that the old connection is dead.
  // Opened in a tab at the back, it has been there since then.
  const hiddenAt = useRef<number | null>(document.visibilityState === "hidden" ? Date.now() : null);
  useEffect(() => {
    if (authState !== "ready") return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") { hiddenAt.current = Date.now(); return; }
      const gone = hiddenAt.current == null ? 0 : Date.now() - hiddenAt.current;
      hiddenAt.current = null;
      if (gone >= 30_000 && !readOnly(connection.get())) refreshQuietly().catch(() => {}); // away: retryNow above does it
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [authState, refreshQuietly]);

  // Once the first screen has its data, and only with signal (never on an offline launch):
  // download the pages the phone needs offline and the likely next ones, and have the worker
  // fill in the reads an offline launch needs (the first launch ran before it was installed).
  useEffect(() => {
    if (authState !== "ready" || openTripId == null || conn.offline) return;
    warmPages();
    warmOfflineCopy(["/api/auth/bootstrap-status", "/api/auth/me", "/api/trips", `/api/trips/${openTripId}`]);
  }, [authState, openTripId, conn.offline]);

  // Only nag about staleness when a plan actually exists — while the user is still
  // collecting legs/places (no plan yet) the first generation is started from the Plan tab.
  const planOutdated =
    !!detail && detail.plan != null && detail.plan.plan_version < detail.trip.plan_version;
  const llmReady = !!currentUser?.llm_api_key;
  // Never for a viewer: the server turns it down.
  const autoReplan = trips.find((t) => t.id === detail?.trip.id)?.my_role !== "viewer"
    && mayReplan(currentUser?.auto_replan, detail?.plan?.mode);

  /** A job was started. This answer can be late: the stream may already have said that it's done, or
   *  another trip may be open. */
  const started = (job: PlanJob) => setPlanJob((now) => (
    job.trip_id !== pickedRef.current || (now && now.id >= job.id) ? now : job
  ));

  // Plan/advisor generation runs as a background job on the server (LLM calls can take minutes on
  // slow/high-end models) — this just kicks it off; the SSE subscription below reports back.
  // `auto`: nobody asked for it, the trip has changed. The buttons pass their click event here.
  const generatePlan = useCallback(async (auto?: unknown) => {
    if (!detail) return;
    if (readOnly(connection.get())) return connection.blocked();
    setError(null);
    try {
      // An edit still waiting would otherwise land after the new plan, and be put into it.
      await planStore(detail.trip.id).save();
      const job = await api.post<PlanJob | null>(`/trips/${detail.trip.id}/generate-plan`, auto === true ? { auto } : undefined);
      if (job) started(job);
      else void refreshQuietly().catch(() => {}); // edited by hand, or made anew, since this phone last read it
    } catch (e: any) {
      setError(e.message);
    }
  }, [detail, refreshQuietly]);

  const reAdvise = useCallback(async () => {
    if (!detail) return;
    if (readOnly(connection.get())) return connection.blocked();
    setError(null);
    try {
      await planStore(detail.trip.id).save(); // it reads what's saved
      started(await api.post<PlanJob>(`/trips/${detail.trip.id}/advise`));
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
    let es: EventSource | undefined;
    let again = 0;
    const listen = () => {
      const stream = (es = new EventSource(`/api/trips/${selectedId}/events`));
      stream.addEventListener("job", (ev: MessageEvent) => {
        const job: PlanJob | null = ev.data ? JSON.parse(ev.data) : null;
        setPlanJob(job);
        if (!job) return;
        const key = `${job.id}:${job.status}`;
        if (handledJobRef.current === key) return;
        handledJobRef.current = key;
        // A new plan is read like somebody else's save: asked for again until it's here. A new review
        // comes with the plan it's about.
        if (job.status === "done" && job.kind === "plan") planStore(selectedId).announced({ id: job.plan_id!, revision: 1 });
        else if (job.status === "done") void refreshQuietly().catch(() => {});
        else if (job.status === "error") setError(job.error || "Generation failed.");
      });
      // Somebody saved the plan (or did while this phone wasn't connected).
      stream.addEventListener("plan", (ev: MessageEvent) => planStore(selectedId).announced(JSON.parse(ev.data)));
      // The browser reconnects a dropped stream by itself, but gives up for good on any answer that
      // isn't one: a proxy's 502 while the server restarts. "Generating…" then never ended.
      stream.onerror = () => {
        if (stream.readyState === EventSource.CLOSED) again = window.setTimeout(listen, 20_000);
      };
    };
    // Only while the page is looked at (it's told where things stand on connecting): over plain http a
    // browser opens six connections to one address, and six tabs holding one each left none to load or
    // save anything with.
    const follow = () => {
      window.clearTimeout(again);
      es?.close();
      if (document.visibilityState !== "hidden") listen();
    };
    follow();
    document.addEventListener("visibilitychange", follow);
    return () => {
      document.removeEventListener("visibilitychange", follow);
      window.clearTimeout(again);
      es?.close();
    };
  }, [selectedId, refreshQuietly]);

  const busy = planJob?.status !== "running" ? null
    : planJob.kind === "advisor" ? "Re-analyzing plan…"
    : detail?.plan ? "Making a new plan… It will replace this one, and changes made until then will be lost."
    : "Generating plan + advisor review…";

  // Plan watcher: when the trip data changes (places added on the map, legs edited, …)
  // and auto-replan is on, regenerate the daily schedule after a short quiet period. Never from
  // the copy: whether the plan is out of date is known once the trip has been read live again.
  // One failed try per change: a provider that was down, or an answer that couldn't be used, was
  // asked for again every few seconds for as long as the app stayed open, each time at a price.
  const replanned = useRef("");
  const change = `${detail?.trip.id}:${detail?.trip.plan_version}`;
  const replanFailed = planJob?.status === "error" && replanned.current === change;
  useEffect(() => {
    if (!planOutdated || !autoReplan || !llmReady || busy || ro || replanFailed) return;
    if (replanTimer.current) window.clearTimeout(replanTimer.current);
    replanTimer.current = window.setTimeout(() => {
      // An edit by hand still on its way makes it a plan that is only replaced when asked to.
      if (detail && planStore(detail.trip.id).pending()) return;
      replanned.current = change;
      void generatePlan(true);
    }, 4000);
    return () => { if (replanTimer.current) window.clearTimeout(replanTimer.current); };
  }, [planOutdated, autoReplan, llmReady, busy, ro, change, replanFailed, generatePlan]);

  /** Another trip: what was refused in this one says nothing about it. */
  const pick = (id: number) => { setError(null); setSelectedId(id); };

  // Read-only, these say so before asking anything (prompt, confirm) that couldn't be acted on.
  async function createTrip() {
    if (readOnly(connection.get())) return connection.blocked();
    const name = window.prompt("Trip name?");
    if (!name) return;
    const t = await api.add<Trip>("/trips", { name });
    await rereadTrips().catch(() => {}); // it's there: the list is asked for again until it says so
    pick(t.id);
    setTab("Overview");
  }

  async function deleteTrip(id: number) {
    if (readOnly(connection.get())) return connection.blocked();
    if (!window.confirm("Delete this trip and everything in it?")) return;
    await api.del(`/trips/${id}`);
    setSelectedId(null);
    await rereadTrips().catch(() => {}); // it's gone: the list is asked for again until it says so
  }

  // A page's code starts downloading on touch-down. Read-only, only for the pages that open then.
  const touchPage = (t: Tab) => { if (!ro || OFFLINE_TABS.includes(t)) preloadPage(t); };

  if (authState === "checking") return null;
  if (authState === "needsSetup") {
    return <SetupAdminForm onDone={(user) => { void signedIn(user); }} />;
  }
  if (authState === "loggedOut") {
    return <AuthGate onSend={loginSent} onLogin={(user) => { void signedIn(user); }} />;
  }

  // A trip picked offline that has no copy: named, with the way back to the one that is kept.
  const unkept = unkeptTrip != null && unkeptTrip === selectedId;
  const keptId = unkept ? savedTrips(userId).find((id) => id !== selectedId && trips.some((t) => t.id === id)) : undefined;
  const keptTrip = trips.find((t) => t.id === keptId);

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
          <button className="notif-bell" ref={bellRef} aria-label="Notifications" aria-expanded={notifOpen} onClick={toggleNotifications}>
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
        <button className={`primary btn-icon${unavailable(ro)}`} aria-disabled={ro || undefined} onClick={createTrip}>
          <Plus size={15} /> New trip
        </button>
        <ul className="trip-list">
          {trips.map((t) => (
            <li key={t.id} className={t.id === selectedId ? "active" : ""}>
              <button className="trip-name" onClick={() => pick(t.id)} dir="auto">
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
              <button className={`trip-del${unavailable(ro)}`} title="Delete trip" aria-label={`Delete ${t.name}`}
                aria-disabled={ro || undefined} onClick={() => deleteTrip(t.id)}><Trash2 size={14} /></button>
            </li>
          ))}
        </ul>
        <div className="sidebar-footer">
          <nav className="sidebar-app-nav">
            {APP_TABS.map((t) => (
              <button key={t} className={t === tab ? "active" : ""}
                onPointerDown={() => touchPage(t)} onClick={() => setTab(t)}>{t}</button>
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
            <button className={`sidebar-logout${unavailable(conn.offline)}`} title="Log out" aria-label="Log out"
              aria-disabled={conn.offline || undefined} onClick={logout}>
              <LogOut size={16} />
            </button>
          </div>
        </div>
      </aside>

      {menuOpen && (
        <div
          className="drawer-overlay" ref={drawerRef} tabIndex={-1}
          role="dialog" aria-modal="true" aria-label="Menu" onClick={() => setMenuOpen(false)}
        >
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
                onPointerDown={() => touchPage(t)} onClick={() => { setTab(t); setMenuOpen(false); }}>{t}</button>
            ))}
            <h4>Trips</h4>
            {trips.map((t) => (
              <div className="drawer-trip" key={t.id}>
                <button className={t.id === selectedId ? "drawer-item active" : "drawer-item"} dir="auto"
                  onClick={() => { pick(t.id); setMenuOpen(false); }}>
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
                <button className={`trip-del${unavailable(ro)}`} title="Delete trip" aria-label={`Delete ${t.name}`}
                  aria-disabled={ro || undefined}
                  onClick={() => deleteTrip(t.id)}><Trash2 size={14} /></button>
              </div>
            ))}
            <button className={`drawer-item${unavailable(ro)}`} aria-disabled={ro || undefined}
              onClick={() => { setMenuOpen(false); void createTrip(); }}>
              <Plus size={16} /> New trip
            </button>
            <div className="drawer-app">
              <h4>App</h4>
              {APP_TABS.map((t) => (
                <button key={t} className={t === tab ? "drawer-item active" : "drawer-item"}
                  onPointerDown={() => touchPage(t)} onClick={() => { setTab(t); setMenuOpen(false); }}>{t}</button>
              ))}
              <div className="sidebar-user drawer-user">
                <span className="hint grow" dir="auto" title={currentUser?.email}>
                  {currentUser?.display_name || currentUser?.email}
                </span>
                <button className={`sidebar-logout${unavailable(conn.offline)}`} title="Log out" aria-label="Log out"
                  aria-disabled={conn.offline || undefined} onClick={() => { setMenuOpen(false); void logout(); }}>
                  <LogOut size={16} />
                </button>
              </div>
            </div>
          </nav>
        </div>
      )}

      <main className="main">
        {/* On every page button, the page's code starts downloading on touch-down, before the
            tap completes (touchPage). */}
        <nav className="tabs">
          {TRIP_TABS.map((t) => (
            <button key={t} className={t === tab ? "tab active" : "tab"}
              onPointerDown={() => touchPage(t)} onClick={() => setTab(t)}>{t}</button>
          ))}
        </nav>

        <OfflineBanner onRetry={retryNow} />
        {error && <WentWrong key={error} what={error} onClose={() => setError(null)} />}
        {refusal && <WentWrong key={refusal} what={refusal} onClose={() => setRefusal(null)} />}
        {busy && (
          <div className="banner busy icon-line">
            <Hourglass size={14} className="spin-slow" /> {busy}
          </div>
        )}
        {trips.map((t) => (t.id !== selectedId || tab !== "Plan") && (
          <UnsavedPlan key={t.id} tripId={t.id} name={t.id === selectedId ? undefined : t.name}
            onOpen={() => { pick(t.id); setTab("Plan"); }} />
        ))}
        {planOutdated && !busy && detail && !APP_TABS.includes(tab) && (
          <div className="banner warn">
            Plan is out of date with your latest changes.
            {/* Read-only, auto re-planning waits for the live trip (the plan watcher above). */}
            {llmReady
              ? autoReplan && !replanFailed
                ? (ro ? "" : " Auto re-planning shortly…")
                : <button className={`inline${unavailable(ro)}`} aria-disabled={ro || undefined}
                    onClick={generatePlan}>Regenerate now</button>
              : " Add an LLM key in Profile to generate it."}
          </div>
        )}

        {/* Keyed by page and trip, so moving away from a page that crashed clears the error, and
            each entry to a page decides afresh whether it can open without a connection.
            Every page but Overview downloads on first use; a page whose file can't be fetched
            throws into this boundary, so the navigation stays usable. */}
        <ErrorBoundary key={`${tab}:${selectedId ?? ""}`} onReset={() => setTab("Overview")}
          offlineOk={OFFLINE_TABS.includes(tab)}>
        <Suspense fallback={<PageLoading page={tab} />}>
        <NeedsConnection page={tab} offlineOk={OFFLINE_TABS.includes(tab)}>
        {tab === "Import" ? (
          <ImportTab
            trips={trips} selectedId={selectedId} llmReady={llmReady} refresh={refresh}
            onImported={async (tripId) => { await rereadTrips().catch(() => {}); pick(tripId); setTab("Overview"); }}
          />
        ) : tab === "Sharing" ? (
          <RoomsTab currentUser={currentUser!} />
        ) : tab === "Profile" ? (
          <ProfileTab currentUser={currentUser!} onUserUpdate={setCurrentUser} logout={logout} />
        ) : tab === "Settings" && currentUser!.role === "admin" ? (
          <SettingsTab currentUser={currentUser!} onSaved={loadAppConfig} />
        ) : !detail ? (
          unkept ? (
            <div className="pad narrow">
              <p className="hint icon-line">
                <CloudOff size={14} aria-hidden="true" />
                <span>
                  <bdi>{trips.find((t) => t.id === selectedId)?.name || "This trip"}</bdi> isn't saved on this
                  phone yet. Open it once with signal to keep it.
                </span>
              </p>
              {keptTrip && <button onClick={() => pick(keptTrip.id)}>Back to <bdi>{keptTrip.name}</bdi></button>}
            </div>
          ) : (
            <p className="hint pad">Select or create a trip.</p>
          )
        ) : tab === "Overview" ? (
          // key: remount per trip so form state seeded from the trip doesn't survive a trip switch
          <OverviewTab key={detail.trip.id} detail={detail} refresh={refresh} onOpenPlan={() => setTab("Plan")} />
        ) : tab === "Places" ? (
          <PlacesTab detail={detail} refresh={refresh} gmapsKey={appConfig?.google_maps_api_key || null}
            llmReady={llmReady} generatePlan={generatePlan} theme={theme} />
        ) : tab === "Plan" ? (
          <PlanTab key={detail.trip.id} detail={detail} refresh={refresh} llmReady={llmReady}
            generatePlan={generatePlan} reAdvise={reAdvise} planJob={planJob} busy={!!busy} theme={theme} />
        ) : tab === "Todos" ? (
          <TodosTab detail={detail} refresh={refresh} />
        ) : tab === "Expenses" ? (
          <ExpensesTab key={detail.trip.id} detail={detail} refresh={refresh} homeCurrency={currentUser?.home_currency || null} />
        ) : (
          <BookingsTab key={detail.trip.id} detail={detail} refresh={refresh} homeCurrency={currentUser?.home_currency || null} />
        )}
        </NeedsConnection>
        </Suspense>
        </ErrorBoundary>
      </main>

      <nav className="bottom-tabs" aria-label="Pages">
        {THUMB_TABS.map(({ tab: t, Icon }) => (
          <button key={t} className={t === tab ? "active" : ""} aria-current={t === tab ? "page" : undefined}
            onPointerDown={() => touchPage(t)} onClick={() => setTab(t)}>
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
