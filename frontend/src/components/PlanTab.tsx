import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlarmClock, BedDouble, CalendarCheck, Car, CarTaxiFront, ChevronLeft, ChevronRight, CircleDot, Clock,
  Flame, Footprints, GripVertical, Hotel, Info, Luggage, Map as MapIcon, MapPin, MapPinOff, Pencil,
  PanelRightClose, Plane, Plus, Route, Shuffle, Sparkles, Sunrise, TrainFront, Trash2,
  TriangleAlert, UtensilsCrossed, Wallet, Wand2,
} from "lucide-react";
import { api } from "../api";
import { parseSqliteUtc, relativeTime, useMinuteClock } from "../clock";
import { connection, readOnly, useConnection } from "../connection";
import { planStore, usePlan } from "../planStore";
import {
  blankDay, fmtDayLabel, fmtDayShort, fromMin, hopBetween, hopShortfall, isoDate,
  itemForPlace, legForDate, moveDayToDate, nowOrNext, retimeDay, scaffoldPlan, toMin, TRANSPORT_FALLBACK,
  transportLabel, tripDates, unscheduledPlaceIds, weekday,
} from "../plan";
import type {
  AdvisorDoc, ChatProposal, Leg, Place, PlanDay, PlanItem, PlanJob, TransportMode, TripDetail,
} from "../types";
import ChangedElsewhere from "./ChangedElsewhere";
import { DatePicker } from "./DateRangePicker";
import DayAdvisor from "./DayAdvisor";
import DayChat from "./DayChat";
import type { DayStop } from "./DayMap";
import ErrorBoundary from "./ErrorBoundary";
import PlaceInsightPanel from "./PlaceInsightPanel";
import TimeField from "./TimeField";
import TransportSurvey from "./TransportSurvey";
import TripImportPanel from "./TripImportPanel";
import { lazyPage, looksOffline } from "../lazyPage";
import { CATEGORY_COLORS } from "../mapColors";

/** The day map brings the map libraries (about 62 kB gzipped). On a phone it starts closed, so
 *  its code downloads the first time it's opened, and Plan itself stays small. No reload key: a
 *  map file that fails must not reload the app from inside Plan, where an edit may be unsaved. */
const DayMap = lazyPage(() => import("./DayMap"));

/** Whether Plan opens with the day map showing: as last chosen, else wider than a phone layout. */
function mapStartsOpen(): boolean {
  let saved: string | null = null;
  try { saved = localStorage.getItem("planMap"); } catch { /* private mode */ }
  return saved ? saved === "open" : !window.matchMedia("(max-width: 1110px)").matches;
}
// This file runs before the trip has loaded, so a map that will be showing starts downloading
// now, alongside the trip, instead of after Plan's first render. Not on a phone that knows it's
// offline: the map can't draw without the network, so Plan says that instead (the day card).
if (navigator.onLine !== false && mapStartsOpen()) DayMap.preload().catch(() => {});

/**
 * The day map couldn't be shown. With a connection, that's one of two things:
 * - Its code didn't arrive (ChunkLoadError): the signal dropped as it was opened, or a deploy
 *   replaced the file. Nothing else would try again (a failed download stays failed until asked,
 *   lazyPage.tsx, and the map never reloads the app, where an edit may be unsaved), so this does:
 *   by itself when it's shown with a connection or the connection comes back, and on a tap. Only
 *   a download that worked starts the map over, and from then on it renders from the loaded code.
 * - The map crashed after its code had loaded. Trying again would only crash it again (a retry
 *   here once remounted it in a loop, about a hundred crashes a second), so it says so and stops.
 *   Another day gets one more try (resetKey, below), so it speaks of this day, and doesn't send
 *   anyone to reload: Plan opens on today, so a stop that breaks today's map breaks it again.
 */
function MapNotLoaded({ error, onLoaded }: { error: Error; onLoaded: () => void }) {
  const [trying, setTrying] = useState(false);
  // ErrorBoundary re-renders this as the connection changes while the code is missing.
  const offline = looksOffline();
  const missing = error.name === "ChunkLoadError";
  const retry = useCallback(() => {
    setTrying(true);
    DayMap.preload().then(onLoaded, () => setTrying(false));
  }, [onLoaded]);
  useEffect(() => { if (missing && !offline) retry(); }, [missing, offline, retry]);
  if (offline) {
    return <div className="day-map empty"><p className="hint icon-line"><MapPinOff size={14} /> The map needs a connection.</p></div>;
  }
  if (!missing) {
    return <div className="day-map empty"><p className="hint icon-line"><MapPinOff size={14} /> The map couldn't be shown for this day.</p></div>;
  }
  return (
    <div className="day-map empty">
      <p className="hint icon-line">
        <MapPinOff size={14} /> The map didn't load. If TripPlanner was just updated, reloading the app gets it.
      </p>
      <div className="row"><button onClick={retry} disabled={trying}>{trying ? "Trying…" : "Try again"}</button></div>
    </div>
  );
}

const KIND_ICON: Record<string, typeof MapPin> = {
  visit: MapPin, meal: UtensilsCrossed, transit: TrainFront, rest: BedDouble,
  checkin: Hotel, checkout: Luggage, flight: Plane, other: CircleDot,
};
const KINDS = ["visit", "meal", "transit", "rest", "checkin", "checkout", "flight", "other"];

const TRANSPORT_ICON: Record<string, typeof Car> = {
  transit: TrainFront, car: Car, walk: Footprints, taxi: CarTaxiFront, mixed: Shuffle,
};

/** Drag sources and drop targets, resolved through data attributes so touch works the same as mouse. */
type DragPayload = { kind: "place"; placeId: number } | { kind: "item"; index: number };
type DropTarget =
  | { kind: "index"; index: number }
  | { kind: "end" }
  | { kind: "tray" }
  /** A day chip. Carries the day's id, so a drop still lands right after dates are shuffled. */
  | { kind: "day"; dayId: string };

/** The card that follows the pointer during a drag. Position is written straight to the node. */
type Ghost = { title: string; meta: string; color: string; width: number; x: number; y: number };

/** Matches the breakpoint where the advisor rail stops sitting beside the days (see styles.css). */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 1110px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1110px)");
    const onChange = (e: MediaQueryListEvent) => setNarrow(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return narrow;
}

export default function PlanTab({
  detail, refresh, llmReady, generatePlan, reAdvise, planJob, busy, gmapsKey, theme,
}: {
  detail: TripDetail;
  refresh: () => Promise<void>;
  llmReady: boolean;
  generatePlan: () => Promise<void>;
  reAdvise: () => Promise<void>;
  planJob: PlanJob | null;
  busy: boolean;
  gmapsKey: string | null;
  theme: "light" | "dark";
}) {
  const { trip, plan, legs, places, bookings } = detail;
  const advising = busy && planJob?.kind === "advisor";
  const narrow = useNarrow();
  // The copy kept for the road is read-only (offline, or back online until the live trip has
  // replaced it): what would change the plan stays where it is and answers a tap with the reason,
  // in the offline notice.
  const ro = readOnly(useConnection());
  const guard = (fn: () => void) => () => (ro ? connection.blocked() : fn());
  const unavailable = (c: boolean) => (c ? " unavailable" : "");

  const placeById = useMemo(() => new Map(places.map((p) => [p.id, p])), [places]);
  const advisor: AdvisorDoc | null = plan?.advisor_json ? safeParse<AdvisorDoc>(plan.advisor_json) : null;
  /** How much the advisor is actually saying — shown on the tab so the rail reads as live. */
  const adviceCount =
    (advisor?.pacing_alerts?.length || 0) + (advisor?.drop_suggestions?.length || 0);
  /** The trip review's undated parts — the only bits that still belong in a whole-trip section. */
  const tripWideCount = advisor?.drop_suggestions?.length || 0;
  /** The advice was written against an earlier version of the plan; edits came after. */
  const adviceStale = plan?.advised_revision != null ? plan.advised_revision !== plan.revision
    : !!plan?.edited_at && !!plan?.generated_at && plan.edited_at > plan.generated_at;

  // ---------- the editable document ----------
  // Held by the trip's store (planStore.ts), not by this page: it outlives a visit to it, saves one
  // edit at a time, and puts what other people saved together with what's typed here.
  const store = planStore(trip.id);
  const { doc, status, error: saveError, held } = usePlan(trip.id);
  // An edit made just before leaving goes out now; the store sees it through.
  useEffect(() => () => { store.release(); void store.save(); }, [store]);

  // ---------- which day is on screen ----------
  // Tracked by the day's id, not its date: moving a day to another date must not lose your place,
  // and two days swapping dates must not silently swap which one you were looking at.
  const days = useMemo(() => doc?.days || [], [doc]);
  const [activeId, setActiveId] = useState<string | null>(null);
  /** The date it was on: a newly generated plan has other days, and stays open on the same one. */
  const activeDateRef = useRef<string | null>(null);
  useEffect(() => {
    if (days.length === 0) return void setActiveId(null);
    setActiveId((cur) => {
      if (cur && days.some((d) => d.id === cur)) return cur;
      const from = activeDateRef.current ?? isoDate(new Date());
      return (days.find((d) => d.date >= from) ?? days[0]).id;
    });
  }, [days]);
  const activeIdRef = useRef<string | null>(null);
  useEffect(() => { activeIdRef.current = activeId; }, [activeId]);

  const dayIndex = days.findIndex((d) => d.id === activeId);
  const day: PlanDay | null = dayIndex >= 0 ? days[dayIndex] : null;
  const activeDate = day?.date ?? null;
  useEffect(() => { if (activeDate) activeDateRef.current = activeDate; }, [activeDate]);
  const activeLeg: Leg | null = activeDate ? legForDate(activeDate, legs) : null;
  const mode: TransportMode = activeLeg?.transport || "";
  /** Jump the strip to whichever day now sits on this date — used by the advisor's date links. */
  const goToDate = (d: string) => setActiveId(days.find((x) => x.date === d)?.id ?? activeId);

  // The trip review's dated entries, narrowed to the day on screen. Twenty-one days of notes is
  // the "too much information" — the two that are about today are the useful part of it.
  const dayAlerts = (advisor?.pacing_alerts || []).filter((a) => a.date === activeDate);
  const dayNotes = (advisor?.day_notes || []).filter((n) => n.date === activeDate);

  // Editing ends when the plan turns read-only, and stays ended once it's back.
  const [editingOn, setEditing] = useState(false);
  const editing = editingOn && !ro;
  useEffect(() => { if (ro) setEditing(false); }, [ro]);
  // Fields that went away with the cursor in them never say it has left, which is what lets go.
  useEffect(() => { store.release(); }, [store, editing, activeId, day?.items?.length]);
  // The chat outlives that, hidden: what was typed, or the day on offer, is still there to go on
  // with. "Done editing" does close it.
  const [chatOpen, setChatOpen] = useState(false);
  useEffect(() => { if (editing) setChatOpen(true); }, [editing]);
  // Closed by default on a phone, where the map pushed the first stop of the day three-quarters
  // of the way down the screen; remembered either way once you've chosen.
  const [showMap, setShowMapState] = useState(mapStartsOpen);
  const setShowMap = (update: (open: boolean) => boolean) => setShowMapState((cur) => {
    const next = update(cur);
    try { localStorage.setItem("planMap", next ? "open" : "closed"); } catch { /* private mode */ }
    return next;
  });
  const [mapLoads, setMapLoads] = useState(0);
  const mapLoaded = useCallback(() => setMapLoads((n) => n + 1), []);
  const [needKey, setNeedKey] = useState(false);
  const clock = useMinuteClock();
  const [surveyOpen, setSurveyOpen] = useState(false);
  const [rail, setRail] = useState<"advisor" | "place">("advisor");
  // Remembered, because whether you want the rail open is a working preference, not a per-visit
  // decision — it was reappearing at full width on every load.
  const [railOpen, setRailOpen] = useState(() => localStorage.getItem("planRail") !== "closed");
  useEffect(() => { localStorage.setItem("planRail", railOpen ? "open" : "closed"); }, [railOpen]);
  const [selected, setSelected] = useState<number | null>(null); // index into the active day's items

  // A day switch invalidates an index into the old day's list.
  useEffect(() => { setSelected(null); }, [activeDate]);

  const selectedPlace: Place | null = (() => {
    if (selected == null || !day) return null;
    const id = day.items?.[selected]?.place_id;
    return id != null ? placeById.get(id) || null : null;
  })();

  // The strip fades out at whichever edge still has days behind it, so a cut-off chip reads as
  // "there's more this way" instead of as a chip that got clipped.
  const stripRef = useRef<HTMLDivElement>(null);
  const choicesRef = useRef<HTMLDivElement>(null);
  const strip = days.map((d) => d.id).join();
  const [edges, setEdges] = useState({ left: false, right: false });
  const updateEdges = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    setEdges({ left: el.scrollLeft > 2, right: el.scrollLeft < max - 2 });
  }, []);
  useEffect(() => {
    stripRef.current?.querySelector<HTMLElement>(".day-chip.active")
      ?.scrollIntoView({ block: "nearest", inline: "center" });
    // The scroll above is smooth, so measure once it has settled as well as right away.
    updateEdges();
    const t = window.setTimeout(updateEdges, 400);
    return () => window.clearTimeout(t);
    // Only when another day is opened or the days themselves change places. What's in them changes
    // with every key, and with every save somebody else makes while this strip is being browsed.
  }, [activeId, strip, updateEdges]);
  useEffect(() => {
    window.addEventListener("resize", updateEdges);
    return () => window.removeEventListener("resize", updateEdges);
  }, [updateEdges]);

  // ---------- mutations ----------
  function patchDay(patch: Partial<PlanDay>) {
    const cur = store.get().doc;
    if (!cur || !day) return;
    store.edit({ ...cur, days: cur.days.map((d) => (d.id === day.id ? { ...d, ...patch } : d)) });
  }

  function patchItem(index: number, patch: Partial<PlanItem>) {
    if (!day) return;
    const items = (day.items || []).slice();
    items[index] = { ...items[index], ...patch };
    patchDay({ items });
  }

  function removeItem(index: number) {
    if (!day) return;
    const items = (day.items || []).slice();
    items.splice(index, 1);
    patchDay({ items });
    setSelected(null);
  }

  function appendItem(item: PlanItem) {
    if (!day) return;
    patchDay({ items: [...(day.items || []), item] });
  }

  /** Order on screen is the truth; a new item just gets a sensible clock label to start from. */
  function timeAt(items: PlanItem[], idx: number, wake: string): string {
    if (idx <= 0) return fromMin(Math.max((toMin(wake) ?? 8 * 60) + 60, 9 * 60));
    const prev = items[idx - 1];
    const m = toMin(prev.time);
    return m == null ? "09:00" : fromMin(m + (prev.duration_min || 0) + 15);
  }

  function retime() {
    if (!day) return;
    patchDay(retimeDay(day, mode, placeById));
  }

  function buildScaffold() {
    store.edit(scaffoldPlan(trip, legs, bookings, store.get().doc));
    setEditing(true);
  }

  function addMissingDays() {
    const cur = store.get().doc;
    if (!cur) return;
    const have = new Set(cur.days.map((d) => d.date));
    const extra = tripDates(trip, legs).filter((d) => !have.has(d)).map((d) => blankDay(d, legs, bookings));
    if (extra.length === 0) return;
    store.edit({ ...cur, days: [...cur.days, ...extra].sort((a, b) => a.date.localeCompare(b.date)) });
  }

  async function setLegTransport(leg: Leg, value: TransportMode) {
    await api.put(`/legs/${leg.id}`, { transport: value });
    await refresh();
  }

  async function dropPlace(placeId: number | null) {
    if (placeId == null) return;
    await api.put(`/places/${placeId}`, { status: "dropped" });
    await refresh();
  }

  // ---------- drag and drop ----------
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  /** The lifted card that follows the pointer. Rendered once per drag; moved imperatively. */
  const [ghost, setGhost] = useState<Ghost | null>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  /** Set to the item index that just landed, so the real row can play its arrival. */
  const [landed, setLanded] = useState<number | null>(null);
  const landTimer = useRef<number | null>(null);
  useEffect(() => () => { if (landTimer.current) window.clearTimeout(landTimer.current); }, []);

  function flagLanded(index: number) {
    setLanded(index);
    if (landTimer.current) window.clearTimeout(landTimer.current);
    landTimer.current = window.setTimeout(() => setLanded(null), 500);
  }

  function resolveTarget(x: number, y: number): DropTarget | null {
    const el = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>("[data-drop]");
    if (!el) return null;
    switch (el.dataset.drop) {
      case "index": return { kind: "index", index: Number(el.dataset.index) };
      case "end": return { kind: "end" };
      case "tray": return { kind: "tray" };
      case "day": return el.dataset.day ? { kind: "day", dayId: el.dataset.day } : null;
      default: return null;
    }
  }

  // Pointer Events rather than HTML5 drag-and-drop — same choice (and reason) as the leg reorder
  // on the Overview tab: one code path that actually works on a phone.
  //
  // The card under the pointer is a copy, moved by writing `transform` straight to the node. It
  // deliberately does not go through React state: a setState per pointermove drops frames on a
  // list this long, and the ghost's position is the one thing that has to track the finger exactly.
  function startDrag(e: React.PointerEvent, payload: DragPayload) {
    e.preventDefault();
    if (activeIdRef.current) store.hold(activeIdRef.current, "items");
    setDragging(payload.kind === "item" ? `item-${payload.index}` : `place-${payload.placeId}`);

    const src = (e.currentTarget as HTMLElement).closest<HTMLElement>(".tray-card, .item");
    const rect = src?.getBoundingClientRect() ?? null;
    const origin = rect ? { x: rect.left, y: rect.top } : { x: e.clientX, y: e.clientY };
    // Where inside the card the pointer grabbed it, so the card doesn't jump under the finger.
    const grab = { x: e.clientX - origin.x, y: e.clientY - origin.y };

    const info = ghostContent(payload);
    if (info) {
      setGhost({
        ...info,
        width: rect?.width ?? 240,
        x: origin.x, y: origin.y,
      });
    }

    let target: DropTarget | null = null;
    let last = { x: e.clientX, y: e.clientY };

    const onMove = (ev: PointerEvent) => {
      last = { x: ev.clientX, y: ev.clientY };
      const g = ghostRef.current;
      if (g) g.style.transform = `translate3d(${ev.clientX - grab.x}px, ${ev.clientY - grab.y}px, 0)`;
      target = resolveTarget(ev.clientX, ev.clientY);
      setOver(
        target == null ? null
          : target.kind === "index" ? `index-${target.index}`
          : target.kind === "day" ? `day-${target.dayId}`
          : target.kind
      );
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setDragging(null);
      setOver(null);
      const landing = target ? applyDrop(payload, target) : null;
      store.release();
      // Dropped nowhere: the card goes back where it came from, so a mis-drop reads as "that
      // didn't take" rather than as something vanishing.
      settleGhost(target ? landing : origin, target ? null : origin, last, grab);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  /** What the lifted card should say. Built from data rather than cloned DOM. */
  function ghostContent(payload: DragPayload): { title: string; meta: string; color: string } | null {
    if (payload.kind === "place") {
      const p = placeById.get(payload.placeId);
      if (!p) return null;
      return {
        title: p.name,
        meta: `${legCity.get(p.leg_id ?? -1) || "no city"} · ${p.duration_min}m`,
        color: CATEGORY_COLORS[p.category] || CATEGORY_COLORS.other,
      };
    }
    const it = day?.items?.[payload.index];
    if (!it) return null;
    const p = it.place_id != null ? placeById.get(it.place_id) : undefined;
    return {
      title: it.title,
      meta: `${it.time}${it.duration_min ? ` · ${it.duration_min}m` : ""}`,
      color: p ? CATEGORY_COLORS[p.category] || CATEGORY_COLORS.other : "var(--border-strong)",
    };
  }

  /**
   * Ends the drag by flying the card to where it actually ended up, then fading it as the real
   * row takes over. `landedIndex` is measured after React has committed, so the destination is
   * the row's real position rather than a guess at it.
   */
  function settleGhost(
    landedIndex: number | null | { x: number; y: number },
    home: { x: number; y: number } | null,
    last: { x: number; y: number },
    grab: { x: number; y: number }
  ) {
    const finish = () => setGhost(null);
    const g = ghostRef.current;
    if (!g) return finish();

    const fly = (to: { x: number; y: number; width?: number } | null) => {
      g.classList.add("landing");
      if (to) {
        g.style.transform = `translate3d(${to.x}px, ${to.y}px, 0)`;
        if (to.width) g.style.width = `${to.width}px`;
      }
      g.style.opacity = "0";
      window.setTimeout(finish, 220);
    };

    if (home) return fly(home);
    if (typeof landedIndex !== "number") {
      // Landed somewhere with no row to fly to — another day, or back in the tray.
      return fly({ x: last.x - grab.x, y: last.y - grab.y - 12 });
    }
    // One frame for the commit to paint, then measure the row it became.
    requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`[data-drop="index"][data-index="${landedIndex}"]`);
      const r = row?.getBoundingClientRect();
      fly(r ? { x: r.left, y: r.top, width: r.width } : null);
      flagLanded(landedIndex);
    });
  }

  /** Returns the index the item landed at in the visible day, or null when it went elsewhere. */
  function applyDrop(payload: DragPayload, target: DropTarget): number | null {
    const cur = store.get().doc;
    const dayId = activeIdRef.current;
    if (!cur || !dayId) return null;
    const days = cur.days.map((d) => ({ ...d, items: [...(d.items || [])] }));
    const di = days.findIndex((d) => d.id === dayId);
    if (di < 0) return null;
    const source = days[di];

    let moving: PlanItem;
    if (payload.kind === "item") {
      const found = source.items[payload.index];
      if (!found) return null;
      moving = found;
      source.items.splice(payload.index, 1);
    } else {
      const place = placeById.get(payload.placeId);
      if (!place) return null;
      moving = itemForPlace(place, "09:00");
    }

    if (target.kind === "tray") {
      // Dragging a scheduled item back to the tray unschedules it; a tray place dropped on the
      // tray is a no-op, and the splice above never touched it.
      store.edit({ ...cur, days });
      setSelected(null);
      return null;
    }

    if (target.kind === "day" && target.dayId !== dayId) {
      const tj = days.findIndex((d) => d.id === target.dayId);
      if (tj < 0) return null;
      const dest = days[tj];
      dest.items.push({ ...moving, time: timeAt(dest.items, dest.items.length, dest.wake_time) });
      store.edit({ ...cur, days });
      setSelected(null);
      return null;
    }

    let idx = target.kind === "end" || target.kind === "day" ? source.items.length : target.index;
    // The splice above already shifted everything below the old slot up by one.
    if (payload.kind === "item" && idx > payload.index) idx -= 1;
    idx = Math.max(0, Math.min(source.items.length, idx));
    const time = payload.kind === "item" ? moving.time : timeAt(source.items, idx, source.wake_time);
    source.items.splice(idx, 0, { ...moving, time });
    store.edit({ ...cur, days });
    setSelected(null);
    return idx;
  }

  // ---------- derived views ----------
  const unscheduled = useMemo(() => unscheduledPlaceIds(doc, places), [doc, places]);

  // The tray used to show only this city's unscheduled places, which hid most of the trip exactly
  // when you wanted to reach for it. It now offers everything, with the narrowing as filters you
  // can drop — including the ones already on a day, since a place can be worth a second visit.
  const [trayCityOnly, setTrayCityOnly] = useState(true);
  const [trayUnusedOnly, setTrayUnusedOnly] = useState(true);
  const [trayQuery, setTrayQuery] = useState("");

  const trayPlaces = useMemo(() => {
    const unusedIds = new Set(unscheduled);
    const q = trayQuery.trim().toLowerCase();
    return places.filter((p) => {
      if (p.status !== "active") return false;
      if (trayUnusedOnly && !unusedIds.has(p.id)) return false;
      // "No city yet" places stay visible under the city filter — they're the ones most in need
      // of being dragged somewhere, and hiding them is how they get forgotten.
      if (trayCityOnly && activeLeg && p.leg_id !== activeLeg.id && p.leg_id != null) return false;
      if (q && !p.name.toLowerCase().includes(q) && !(p.notes || "").toLowerCase().includes(q)) return false;
      return true;
    });
  }, [places, unscheduled, trayUnusedOnly, trayCityOnly, activeLeg, trayQuery]);

  const legCity = useMemo(() => new Map(legs.map((l) => [l.id, l.city])), [legs]);
  const scheduledIds = useMemo(
    () => new Set(places.map((p) => p.id).filter((id) => !unscheduled.includes(id))),
    [places, unscheduled]
  );

  // ---------- moving a day to another date ----------
  function moveDay(date: string | null) {
    const cur = store.get().doc;
    if (!cur || !day || !date || date === day.date) return;
    store.edit(moveDayToDate(cur, day.id, date));
  }
  const dateTakenBy = (date: string) => days.find((d) => d.date === date && d.id !== day?.id);

  // ---------- applying what the chat proposed ----------
  // Places the chat found are created here, not on the server, so they go through the same
  // endpoint as any place you add by hand and land in the trip list like everything else.
  // The places a proposal has already put on the trip, for when the signal goes half-way through:
  // "Use this day" again goes on from there instead of adding the first ones a second time.
  const createdFor = useRef(new WeakMap<ChatProposal, Map<string, number>>());
  async function applyChatProposal(proposal: ChatProposal, dayId: string) {
    const refToId = createdFor.current.get(proposal) ?? new Map<string, number>();
    createdFor.current.set(proposal, refToId);
    for (const np of proposal.new_places) {
      if (refToId.has(np.ref)) continue;
      const created = await api.add<Place>(`/trips/${trip.id}/places`, {
        name: np.name,
        category: "other",
        lat: np.lat, lng: np.lng,
        google_place_id: np.google_place_id || "",
        gmaps_url: np.gmaps_url || "",
        notes: np.address || "",
        leg_id: activeLeg?.id ?? null,
        duration_min: 60,
      }, { quiet: true });
      refToId.set(np.ref, created.id);
    }
    const items: PlanItem[] = proposal.items.map((it) => {
      const { new_place_ref, ...rest } = it;
      return {
        ...rest,
        place_id: new_place_ref ? refToId.get(new_place_ref) ?? null : it.place_id ?? null,
      };
    });
    // Read only now: adding the places took a while, and the plan may have been edited meanwhile.
    const cur = store.get().doc;
    if (!cur?.days.some((d) => d.id === dayId)) throw new Error("That day is no longer in the plan.");
    store.edit({ ...cur, days: cur.days.map((d) =>
      d.id === dayId ? { ...d, summary: proposal.summary, wake_time: proposal.wake_time, items } : d
    ) });
    setSelected(null);
    if (proposal.new_places.length) await refresh();
  }

  const stops: DayStop[] = useMemo(() => {
    const out: DayStop[] = [];
    (day?.items || []).forEach((it, i) => {
      const p = it.place_id != null ? placeById.get(it.place_id) : undefined;
      if (!p || p.lat == null || p.lng == null) return;
      out.push({
        key: String(i),
        lat: p.lat, lng: p.lng,
        label: String(out.length + 1),
        title: `${it.time} · ${p.name}`,
        color: CATEGORY_COLORS[p.category] || CATEGORY_COLORS.other,
      });
    });
    return out;
  }, [day, placeById]);

  // ---------- empty state ----------
  // A hand-built plan needs dates to hang days off; without them there is nothing to scaffold.
  const plannable = tripDates(trip, legs).length > 0;

  if (!doc || doc.days.length === 0) {
    return (
      <div className="pad narrow">
        <h2>Daily plan</h2>
        <p className="hint">
          Two ways in. Either lay the days out yourself from the places and bookings you've already
          entered, or let the generator arrange them — it schedules <em>only the places you chose</em>,
          it never adds new attractions.
        </p>
        <div className="plan-start">
          <button className={`primary btn-icon${unavailable(ro)}`} aria-disabled={ro || undefined}
            onClick={guard(buildScaffold)} disabled={!plannable}
            title={plannable ? "" : "Set the trip dates (or a leg's dates) on the Overview tab first"}>
            <Pencil size={15} /> Build it myself
          </button>
          <button className={`btn-icon${unavailable(ro)}`} aria-disabled={ro || undefined}
            onClick={generatePlan} disabled={!llmReady || busy}>
            <Sparkles size={15} className="ai-mark" /> {llmReady ? "Generate with AI" : "Add an LLM key in Profile first"}
          </button>
        </div>
        <p className="hint">
          {plannable
            ? "Building it yourself creates one card per day, already in the right city, with your bookings and stated arrival times dropped in. You then drag your places onto them."
            : "This trip has no dates yet — both routes need days to hang the plan off. Fill them in on the Overview tab, or just say what you're thinking below and let it work them out."}
        </p>

        {/* Neither route works on an empty trip, and filling the Overview in by hand first is a
            lot to ask of someone who only knows "ten days in Portugal in October". */}
        <h3>Or just describe it</h3>
        <p className="hint">
          Say where you're going and what you want to do, in whatever words you'd use. It fills in the
          cities, dates, places and bookings you mention — then come back here and lay out the days.
        </p>
        <TripImportPanel
          tripId={trip.id} llmReady={llmReady} onApplied={refresh}
          placeholder={"e.g. Ten days in Portugal in October — Lisbon first, then three days in Porto.\nWant to see Belém Tower, the Jerónimos Monastery and Livraria Lello, and do a port cellar tour.\nFlying out of Tel Aviv, budget around €2000."}
        />
      </div>
    );
  }

  const planned = new Set(days.map((d) => d.date));
  const missingDays = tripDates(trip, legs).filter((d) => !planned.has(d)).length;
  const stampAt = parseSqliteUtc(plan?.mode === "manual" && plan?.edited_at ? plan.edited_at : plan?.generated_at);
  const stamp = stampAt ? `${plan?.mode === "manual" && plan?.edited_at ? "edited" : "generated"} ${relativeTime(stampAt, clock)}` : "";
  // On today's page, the row running now (or starting next) gets the highlighter.
  const live = day && day.date === isoDate(clock) && !editing
    ? nowOrNext(day, clock.getHours() * 60 + clock.getMinutes()) : null;

  return (
    <div className={`plan-layout${railOpen ? "" : " rail-collapsed"}${ghost ? " dragging-now" : ""}`}>
      {/* Into <body>, for the same reason the date popover goes there: .plan-days scrolls, and a
          scroll container clips a card being dragged over its edge. */}
      {ghost && createPortal(
        <div
          ref={ghostRef} className="drag-ghost" aria-hidden="true"
          style={{ width: ghost.width, transform: `translate3d(${ghost.x}px, ${ghost.y}px, 0)` }}
        >
          <span className="drag-ghost-dot" style={{ background: ghost.color }} />
          <span className="drag-ghost-text">
            <strong dir="auto">{ghost.title}</strong>
            <span className="drag-ghost-meta">{ghost.meta}</span>
          </span>
          <GripVertical size={13} className="tray-grip" />
        </div>,
        document.body
      )}

      {surveyOpen && (
        <TransportSurvey legs={legs} bookings={bookings} onSet={setLegTransport} onClose={() => setSurveyOpen(false)} />
      )}
      {narrow && selectedPlace && (
        <div className="modal-overlay" onClick={() => setSelected(null)}>
          <div className="modal insight-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="modal-scroll">
              <PlaceInsightPanel
                place={selectedPlace} city={activeLeg?.city || ""} llmReady={llmReady}
                onClose={() => setSelected(null)}
              />
            </div>
          </div>
        </div>
      )}

      <div className="plan-days">
        <div className="row spread plan-head">
          <h2>
            Daily plan {stampAt && <span className="hint" title={stampAt.toLocaleString()}>{stamp}</span>}
            {status === "saving" && <span className="hint"> · saving…</span>}
            {status === "saved" && Object.keys(held).length === 0 && <span className="hint"> · saved</span>}
          </h2>
          <div className="plan-head-actions">
            <button
              className={`chip-toggle${editing ? " active" : ""}${unavailable(ro)}`} aria-pressed={editing}
              aria-disabled={ro || undefined} onClick={guard(() => { setEditing((v) => !v); setChatOpen(false); })}
            ><Pencil size={13} /> {editing ? "Done editing" : "Edit"}</button>
            {/* Only a view, so it works offline too (the day card then says the map needs a
                connection). Opening starts the map's download: a fresh attempt, if it failed before. */}
            <button className={`chip-toggle${showMap ? " active" : ""}`} aria-pressed={showMap}
              onClick={() => {
                if (!showMap && stops.length && !looksOffline()) DayMap.preload().catch(() => {});
                setShowMap((v) => !v);
              }}><MapIcon size={13} /> Map</button>
            <button className={`chip-toggle${unavailable(ro)}`} aria-disabled={ro || undefined}
              onClick={guard(() => setSurveyOpen(true))}><Route size={13} /> Transport</button>
            {/* Without a key it explains itself on tap: a greyed-out button with the reason in a
                hover tooltip says nothing at all on a phone. Read-only, the offline notice explains. */}
            <button className={`chip-toggle${llmReady && !ro ? "" : " unavailable"}`} disabled={busy}
              aria-disabled={ro || undefined}
              onClick={ro ? connection.blocked : llmReady ? generatePlan : () => setNeedKey((v) => !v)}
              title={llmReady ? "Replace this plan with a generated one" : "Needs an LLM key — add one in Profile"}>
              <Sparkles size={13} className="ai-mark" /> Regenerate
            </button>
          </div>
        </div>
        {needKey && !llmReady && (
          <div className="alert small icon-line" role="status">
            <Info size={13} /> Regenerating needs an LLM key. Add one in Profile → LLM connection, or keep editing this plan by hand.
          </div>
        )}

        {/* An edit made as the connection dropped stays on screen, and goes out by itself once it's back. */}
        {saveError && (
          <div className="alert icon-line" role="status">
            <TriangleAlert size={13} />
            <span className="grow">
              {saveError.offline
                ? "Your last change isn't saved yet. It will be once TripPlanner can be reached, so keep the app open."
                : `Couldn't save: ${saveError.message}`}
            </span>
            {saveError.refused
              ? <button className="inline" onClick={() => store.discard()}>Show the saved plan</button>
              : !ro && <button className="inline" onClick={() => void store.save()}>Try again</button>}
          </div>
        )}
        <div ref={choicesRef}>
          {doc.days.filter((d) => held[d.id]).map((d) => (
            <ChangedElsewhere key={d.id} date={d.date} other={held[d.id]}
              onOpen={d.id === activeId ? undefined : () => setActiveId(d.id)}
              onChoose={(whose) => store.choose(d.id, whose)} />
          ))}
        </div>
        {doc.notes && <p className="hint" dir="auto">{doc.notes}</p>}

        {/* Day navigation. In edit mode each chip is also a drop target, which is how an item
            moves to another day while only one day is on screen. */}
        <div className="day-nav">
          <button className="day-nav-arrow" aria-label="Previous day" disabled={dayIndex <= 0}
            onClick={() => setActiveId(days[dayIndex - 1].id)}><ChevronLeft size={18} /></button>
          <div className="day-strip-wrap">
            <span className={`strip-fade left${edges.left ? " show" : ""}`} aria-hidden="true" />
            <div className="day-strip" ref={stripRef} onScroll={updateEdges}>
              {doc.days.map((d) => (
                <button
                  key={d.id}
                  data-drop={editing ? "day" : undefined}
                  data-day={d.id}
                  className={`day-chip${d.id === activeId ? " active" : ""}${over === `day-${d.id}` ? " drag-over" : ""}`}
                  onClick={() => {
                    setActiveId(d.id);
                    if (held[d.id]) choicesRef.current?.scrollIntoView({ block: "nearest" });
                  }}
                >
                  <span className="day-chip-top">
                    <span className="day-chip-dow">{weekday(d.date)}</span>
                    {/* The strip stays put while the day scrolls, so this is seen while a stop further
                        down is being edited; the choice itself waits above the strip. */}
                    {held[d.id] ? (
                      <span className="day-chip-count unsaved"><TriangleAlert size={10} /> Not saved</span>
                    ) : (
                      <span className="day-chip-count">
                        {d.items?.length || 0} {(d.items?.length || 0) === 1 ? "stop" : "stops"}
                      </span>
                    )}
                  </span>
                  <span className="day-chip-date">{fmtDayShort(d.date)}</span>
                  <span className="day-chip-city" dir="auto">{d.city || "—"}</span>
                </button>
              ))}
            </div>
            <span className={`strip-fade right${edges.right ? " show" : ""}`} aria-hidden="true" />
          </div>
          <button className="day-nav-arrow" aria-label="Next day" disabled={dayIndex < 0 || dayIndex >= days.length - 1}
            onClick={() => setActiveId(days[dayIndex + 1].id)}><ChevronRight size={18} /></button>
        </div>

        {missingDays > 0 && (
          <div className="alert small">
            {missingDays} {missingDays === 1 ? "day of this trip isn't" : "days of this trip aren't"} in the plan.
            <button className={`inline${unavailable(ro)}`} aria-disabled={ro || undefined}
              onClick={guard(addMissingDays)}>Add them</button>
          </div>
        )}

        {day && (
          // While the cursor is in one of its fields, what other people change waits: a list that
          // moved under it would put the next letter into another stop.
          <div className="day-card day-card-full" onBlur={() => store.release()}
            onFocus={(e) => {
              if (e.target.matches("input, select, textarea")) store.hold(day.id, e.target.closest(".plan-items") ? "items" : "summary");
            }}>
            <div className="day-head">
              <strong>{fmtDayLabel(day.date)}</strong> · <span dir="auto">{day.city}</span>
              <span className="grow" />
              <span className={`wake ${day.wake_time < "07:30" ? "early" : ""}`}>
                <AlarmClock size={12} /> wake {day.wake_time}
              </span>
            </div>

            {/* How this city gets crossed — the number every travel estimate below comes from.
                Read-only, it keeps its look, because it says that as well as changing it. */}
            <button className={`transport-chip${mode ? "" : " unset"}`} aria-disabled={ro || undefined}
              onClick={guard(() => setSurveyOpen(true))}>
              {(() => { const Icon = TRANSPORT_ICON[mode] || Route; return <Icon size={13} />; })()}
              {mode
                ? <>Getting around {day.city || "here"}: <strong>{transportLabel(mode)}</strong></>
                : <>Getting around {day.city || "here"} isn't set — estimating as {TRANSPORT_FALLBACK.label.toLowerCase()}</>}
            </button>

            {day.alarm_reason && (
              <div className="alarm-reason icon-line" dir="auto"><AlarmClock size={12} /> {day.alarm_reason}</div>
            )}

            {editing ? (
              <>
                <div className="day-edit-row">
                  <label className="block">Summary
                    <input dir="auto" value={day.summary || ""} placeholder="What today is about"
                      onChange={(e) => patchDay({ summary: e.target.value })} />
                  </label>
                  <button className="small btn-icon" onClick={retime} title="Recalculate every time from the order, holding fixed items in place">
                    <Wand2 size={13} /> Re-time day
                  </button>
                </div>
                {/* The day is an object with a date, not a date with contents — so this moves the
                    whole day, and trades places with whatever already sits on the target date
                    rather than stacking two days onto one. */}
                <div className="day-edit-row">
                  <label className="block drp-label">This day happens on
                    <DatePicker value={day.date} onChange={moveDay} label="Pick a date" />
                  </label>
                  <span className="hint day-move-hint">
                    The day moves whole — items, notes and its chat come with it. Landing on a date
                    another day already holds swaps the two.
                  </span>
                </div>
              </>
            ) : (
              day.summary && <div className="hint" dir="auto">{day.summary}</div>
            )}

            {showMap && (stops.length === 0 ? (
              // Nothing to map: say so here, without downloading the map libraries for one sentence
              // or holding a map-sized box that collapses when they arrive.
              <div className="day-map empty">
                <p className="hint icon-line">
                  <MapPinOff size={14} /> Nothing on today's plan has coordinates yet. Pin places on the Places tab and they'll show up here.
                </p>
              </div>
            ) : looksOffline() ? (
              // Its tiles come from the network, so offline the map isn't even downloaded.
              <div className="day-map empty">
                <p className="hint icon-line"><MapPinOff size={14} /> The map needs a connection.</p>
              </div>
            ) : (
              // A map that can't load (offline, say) costs the map, not the day's plan. While its
              // code downloads, an empty box the map's size holds the rows below in place. Once
              // it has loaded after all, the boundary starts over (its key). Another day gets one
              // more try (resetKey): a stop that crashed the map on one day doesn't hide it on all.
              <ErrorBoundary key={mapLoads} resetKey={day.date} fallback={(error) => <MapNotLoaded error={error} onLoaded={mapLoaded} />}>
                <Suspense fallback={<div className="day-map" aria-busy="true" />}>
                  <DayMap
                    stops={stops} gmapsKey={gmapsKey} theme={theme} fitKey={day.date}
                    selectedKey={selected == null ? null : String(selected)}
                    onSelect={(k) => { setSelected(Number(k)); setRail("place"); }}
                  />
                </Suspense>
              </ErrorBoundary>
            ))}

            <ul className="items plan-items">
              {(day.items || []).map((it, i) => {
                const place = it.place_id != null ? placeById.get(it.place_id) : undefined;
                const prev = i > 0 ? day.items[i - 1] : null;
                const hop = prev ? hopBetween(prev, it, placeById, mode) : null;
                const short = prev && hop ? hopShortfall(prev, it, hop) : 0;
                const KindIcon = KIND_ICON[it.kind] || CircleDot;
                return (
                  <li key={i} className="plan-row">
                    {hop && (
                      <div className={`hop${short > 0 ? " tight" : ""}`}>
                        {(() => { const Icon = TRANSPORT_ICON[mode] || Route; return <Icon size={11} />; })()}
                        ~{hop.minutes} min · {hop.km.toFixed(1)} km
                        {short > 0 && <span className="hop-short"> · {short} min short</span>}
                      </div>
                    )}
                    <div
                      data-drop={editing ? "index" : undefined}
                      data-index={i}
                      className={
                        `item kind-${it.kind}` +
                        (selected === i ? " selected" : "") +
                        (dragging === `item-${i}` ? " dragging" : "") +
                        (over === `index-${i}` ? " drag-over" : "") +
                        (landed === i ? " just-landed" : "") +
                        (live?.index === i ? ` live ${live.state}` : "")
                      }
                      aria-current={live?.index === i && live.state === "now" ? "time" : undefined}
                    >
                      {editing && (
                        <button
                          type="button" className="item-drag" aria-label="Drag to reorder"
                          onPointerDown={(e) => startDrag(e, { kind: "item", index: i })}
                        ><GripVertical size={14} /></button>
                      )}

                      {editing ? (
                        <div className="item-edit">
                          <div className="item-edit-top">
                            <TimeField value={it.time || ""} label={`Start time for ${it.title}`}
                              onSave={(v) => patchItem(i, { time: v })} />
                            <select value={it.kind} onChange={(e) => patchItem(i, { kind: e.target.value })} aria-label="Kind">
                              {KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
                            </select>
                            <label className="item-dur">
                              <input type="number" min={0} step={15} value={it.duration_min ?? 0}
                                onChange={(e) => patchItem(i, { duration_min: Number(e.target.value) })} aria-label="Minutes" />
                              <span className="hint">min</span>
                            </label>
                            {it.pinned && <span className="pin-badge" title="Comes from a booking or a stated arrival time"><Clock size={11} /> fixed</span>}
                            <button className="icon-btn danger-ghost" aria-label="Remove from the day"
                              onClick={() => removeItem(i)}><Trash2 size={14} /></button>
                          </div>
                          <input dir="auto" className="item-title-input" value={it.title}
                            onChange={(e) => patchItem(i, { title: e.target.value })} aria-label="Title" />
                        </div>
                      ) : (
                        <>
                          <span className="time">{it.time}</span>
                          <span className="icon"><KindIcon size={13} /></span>
                          <span dir="auto" className="grow">
                            {live?.index === i && <span className="live-pill">{live.state === "now" ? "Now" : "Next"}</span>}
                            {it.title}
                            {place?.status === "dropped" && <em className="hint"> (dropped from the trip)</em>}
                            {it.details && <div className="item-details" dir="auto">{it.details}</div>}
                            {it.tip && <div className="item-tip icon-line" dir="auto"><Sparkles size={11} className="ai-mark" /> {it.tip}</div>}
                          </span>
                          {/* Duration and the info button ride together on the first line. Left
                              as separate flex children the button took align-self:center and sank
                              to the middle of a three-line row while the duration stayed at the
                              top, which is the alignment that broke. */}
                          <span className="item-end">
                            <span className="hint nowrap">{it.duration_min ? `${it.duration_min}m` : ""}</span>
                            {place && (
                              <button
                                className="icon-btn item-info" title={`About ${place.name}`} aria-label={`About ${place.name}`}
                                onClick={() => { setSelected(i); setRail("place"); }}
                              ><Info size={14} /></button>
                            )}
                          </span>
                        </>
                      )}

                      {editing && place && (
                        <button
                          className="icon-btn item-info" title={`About ${place.name}`} aria-label={`About ${place.name}`}
                          onClick={() => { setSelected(i); setRail("place"); }}
                        ><Info size={14} /></button>
                      )}
                    </div>
                  </li>
                );
              })}

              {editing && (
                <li
                  data-drop="end"
                  className={`drop-end${over === "end" ? " drag-over" : ""}`}
                >Drop a place here to add it at the end of the day</li>
              )}
              {(day.items || []).length === 0 && !editing && (
                <li className="hint">Nothing scheduled for this day yet — hit Edit and drag places in.</li>
              )}
            </ul>

            {editing && (
              <div className="day-add-row">
                <button className="small btn-icon" onClick={() => appendItem({
                  time: timeAt(day.items || [], (day.items || []).length, day.wake_time),
                  kind: "meal", title: "Meal", place_id: null, duration_min: 60,
                })}><Plus size={13} /> Meal</button>
                <button className="small btn-icon" onClick={() => appendItem({
                  time: timeAt(day.items || [], (day.items || []).length, day.wake_time),
                  kind: "rest", title: "Rest", place_id: null, duration_min: 60,
                })}><Plus size={13} /> Rest</button>
                <button className="small btn-icon" onClick={() => appendItem({
                  time: timeAt(day.items || [], (day.items || []).length, day.wake_time),
                  kind: "other", title: "New item", place_id: null, duration_min: 30,
                })}><Plus size={13} /> Something else</button>
              </div>
            )}

            {day.warnings?.map((w, i) => (
              <div className="alert small icon-line" key={i}><TriangleAlert size={12} /> {w}</div>
            ))}
          </div>
        )}

        {/* Every place on the trip, ready to drag onto the day. The filters narrow it; none of
            them hide anything you can't get back with one click. */}
        {editing && (
          <div
            data-drop="tray"
            className={`plan-tray${over === "tray" ? " drag-over" : ""}`}
          >
            <div className="row spread">
              <h3>Your places <span className="hint">{trayPlaces.length} of {places.length}</span></h3>
              <span className="hint">Drag onto the day — or drag a scheduled item back here to take it off.</span>
            </div>
            <div className="tray-filters">
              <input
                dir="auto" className="tray-search" placeholder="Search your places…"
                value={trayQuery} onChange={(e) => setTrayQuery(e.target.value)}
              />
              <button
                className={`chip-toggle${trayCityOnly ? " active" : ""}`} aria-pressed={trayCityOnly}
                onClick={() => setTrayCityOnly((v) => !v)}
                title="Show only places in this day's city (places with no city always show)"
              >{activeLeg ? activeLeg.city : "This city"}</button>
              <button
                className={`chip-toggle${trayUnusedOnly ? " active" : ""}`} aria-pressed={trayUnusedOnly}
                onClick={() => setTrayUnusedOnly((v) => !v)}
                title="Hide places already scheduled somewhere in the plan"
              >Not scheduled yet</button>
            </div>
            <div className="tray-list">
              {trayPlaces.map((p) => (
                <div
                  key={p.id}
                  className={`tray-card${dragging === `place-${p.id}` ? " dragging" : ""}`}
                  onPointerDown={(e) => startDrag(e, { kind: "place", placeId: p.id })}
                >
                  <span className="tray-dot" style={{ background: CATEGORY_COLORS[p.category] || CATEGORY_COLORS.other }} />
                  <span className="grow tray-name" dir="auto">
                    {p.name}
                    <span className="tray-meta">
                      {legCity.get(p.leg_id ?? -1) || "no city"} · {p.duration_min}m · {p.priority}
                    </span>
                  </span>
                  {scheduledIds.has(p.id) && <span className="tray-badge" title="Already on a day">on a day</span>}
                  <GripVertical size={13} className="tray-grip" />
                </div>
              ))}
              {trayPlaces.length === 0 && (
                <p className="hint">
                  {places.length === 0
                    ? "No places on this trip yet — add them on the Places tab."
                    : "Nothing matches those filters. Turn one off above to see more."}
                </p>
              )}
            </div>
          </div>
        )}

        {/* Per-day, because "replan the day" only means anything against a specific day. */}
        {(editing || chatOpen) && day && (
          <div hidden={!editing}>
            <DayChat tripId={trip.id} day={day} llmReady={llmReady} onApply={applyChatProposal} />
          </div>
        )}

        {unscheduled.length > 0 && !editing && (
          <div className="alert">
            Not on any day yet: {unscheduled.map((id) => placeById.get(id)?.name || `#${id}`).join(", ")}
          </div>
        )}
      </div>

      <aside className={`advisor${railOpen ? "" : " collapsed"}`}>
        {/* Collapsed, the rail is a strip of buttons that reopen it — it stops holding 350px of a
            laptop screen open for advice you've already read, without hiding that it's there. */}
        {!railOpen ? (
          <div className="rail-stub">
            <button className="rail-stub-btn" title="Show the advisor" aria-label="Show the advisor"
              onClick={() => { setRail("advisor"); setRailOpen(true); }}>
              <Sparkles size={16} className="ai-mark" />
              {adviceCount > 0 && <span className="rail-count">{adviceCount}</span>}
            </button>
            <button className="rail-stub-btn" title="Show the selected place" aria-label="Show the selected place"
              disabled={!selectedPlace}
              onClick={() => { setRail("place"); setRailOpen(true); }}>
              <Info size={16} />
            </button>
            <span className="rail-stub-label">Advisor</span>
          </div>
        ) : (
        <>
        <div className="rail-tabs">
          <button className={rail === "advisor" ? "active" : ""} onClick={() => setRail("advisor")}>
            <Sparkles size={13} className="ai-mark" /> Advisor
            {adviceCount > 0 && <span className="rail-count">{adviceCount}</span>}
          </button>
          <button className={rail === "place" ? "active" : ""} onClick={() => setRail("place")} disabled={!selectedPlace}>
            <Info size={13} /> Place
          </button>
          <button className="rail-close" title="Collapse this panel" aria-label="Collapse this panel"
            onClick={() => setRailOpen(false)}><PanelRightClose size={15} /></button>
        </div>

        {rail === "place" ? (
          selectedPlace ? (
            <PlaceInsightPanel place={selectedPlace} city={activeLeg?.city || ""} llmReady={llmReady} />
          ) : (
            <p className="hint">Tap a stop on the day (or a pin on the map) to read about it.</p>
          )
        ) : (
          <>
            {/* Day first. The trip-wide review is below and folded away: it is the right thing to
                read once, and the wrong thing to have open while you are moving items around. */}
            {day && <DayAdvisor tripId={trip.id} day={day} llmReady={llmReady} />}

            {/* The dated parts of the trip-wide review, narrowed to the day on screen. */}
            {(dayAlerts.length > 0 || dayNotes.length > 0) && (
              <section className="day-advice">
                <h3 className="icon-line"><CalendarCheck size={14} /> From the trip review</h3>
                {dayAlerts.map((a, i) => (
                  <div key={i} className={`alert small type-${a.type}`}>
                    <AdvisorIcon type={a.type} /> <span dir="auto">{a.message}</span>
                  </div>
                ))}
                {dayNotes.map((n, i) => <p key={i} className="hint" dir="auto">{n.note}</p>)}
              </section>
            )}

            <details className="trip-review">
              <summary>
                <Sparkles size={13} className="ai-mark" /> Across the whole trip
                {tripWideCount > 0 && <span className="rail-count">{tripWideCount}</span>}
              </summary>
            <div className="row spread">
              <h2 className="icon-line">Trip review</h2>
              <button className={`small${unavailable(ro)}`} aria-disabled={ro || undefined}
                onClick={reAdvise} disabled={!llmReady || advising}>{advising ? "…" : "Re-analyze"}</button>
            </div>
            <p className="hint">
              The advisor never suggests new places — it only tells you what to drop, when to rest, and
              when you'll have to get up early. It reads whatever is saved, hand-built plans included.
            </p>
            {/* It reads the plan as it was when it last ran, so once you've edited the day it is
                describing something that no longer exists. Saying so is the difference between a
                panel that looks broken and one that's honestly out of date. */}
            {advisor && adviceStale && (
              <div className="alert small icon-line">
                <TriangleAlert size={12} />
                <span className="grow">You've edited the plan since this was written.</span>
                <button className={`inline${unavailable(ro)}`} aria-disabled={ro || undefined}
                  onClick={reAdvise} disabled={!llmReady || advising}>
                  {advising ? "Re-reading…" : "Re-analyze"}
                </button>
              </div>
            )}
            {!advisor && <p className="hint">No analysis yet.</p>}
            {advisor && (
              <>
                <p dir="auto">{advisor.overall}</p>
                {advisor.pacing_alerts?.length > 0 && (
                  <>
                    <h3>Pacing</h3>
                    {advisor.pacing_alerts.map((a, i) => (
                      <div key={i} className={`alert type-${a.type}`}>
                        <button className="alert-date" onClick={() => goToDate(a.date)}>{a.date}</button>{" "}
                        <AdvisorIcon type={a.type} /> <span dir="auto">{a.message}</span>
                      </div>
                    ))}
                  </>
                )}
                {advisor.drop_suggestions?.length > 0 && (
                  <>
                    <h3>Consider dropping</h3>
                    {advisor.drop_suggestions.map((s, i) => (
                      <div key={i} className="alert">
                        <strong dir="auto">{s.place_name}</strong> — <span dir="auto">{s.reason}</span>
                        {s.place_id != null && placeById.get(s.place_id)?.status === "active" && (
                          <button className={`small${unavailable(ro)}`} aria-disabled={ro || undefined}
                            onClick={guard(() => void dropPlace(s.place_id))}>Drop it</button>
                        )}
                      </div>
                    ))}
                  </>
                )}
                {advisor.day_notes?.length > 0 && (
                  <>
                    <h3>Day notes</h3>
                    {advisor.day_notes.map((n, i) => (
                      <p key={i} className="hint">
                        <button className="alert-date" onClick={() => goToDate(n.date)}>{n.date}</button>{" "}
                        <span dir="auto">{n.note}</span>
                      </p>
                    ))}
                  </>
                )}
              </>
            )}
            </details>
          </>
        )}
        </>
        )}
      </aside>
    </div>
  );
}

function AdvisorIcon({ type }: { type: string }) {
  const Icon = ({
    overload: Flame, early_wake: Sunrise, rest_needed: BedDouble,
    transit_heavy: TrainFront, budget: Wallet,
  } as Record<string, typeof Flame>)[type] || TriangleAlert;
  return <Icon size={13} />;
}

function safeParse<T>(s: string): T | null {
  try { return JSON.parse(s) as T; } catch { return null; }
}
