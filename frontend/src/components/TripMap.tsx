import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ExternalLink, FerrisWheel, LocateFixed, MapPin, Plane, ShoppingBag,
  TrainFront, TriangleAlert, UtensilsCrossed,
} from "lucide-react";
import { api, gmapsLink, parseGmapsUrl } from "../api";
import { haversineKm } from "../plan";
import type { Leg, Place, TripDetail } from "../types";
import ConfirmPlanDialog, { PlanGateChoice } from "./ConfirmPlanDialog";
import { lazyPage } from "../lazyPage";
import { CATEGORY_COLORS } from "../mapColors";
import { useKeyRefused, useMapLibrary } from "../mapLibrary";
import { reloadApp } from "../planStore";
import MapPart, { preloadMap, type MapParts } from "./MapPart";

type Pending = { lat: number; lng: number; name: string; google_place_id?: string; photo_ref?: string };
type SearchResult = { name: string; address: string; lat: number | null; lng: number | null; google_place_id?: string; photo_ref?: string };

/**
 * Trip-relevant points of interest, toggled on top of the base map. These are Google's own
 * POI layers switched on and off through map styles — no Places lookups, so no extra
 * billing and no markers of our own competing with the trip's places.
 */
type PoiKey = "attractions" | "shopping" | "food" | "rail" | "airport";
const POI_LAYERS: {
  key: PoiKey; label: string; Icon: typeof FerrisWheel; features: string[];
}[] = [
  { key: "attractions", label: "Attractions", Icon: FerrisWheel, features: ["poi.attraction", "poi.park", "poi.place_of_worship"] },
  { key: "shopping", label: "Shopping", Icon: ShoppingBag, features: ["poi.business"] },
  { key: "food", label: "Food", Icon: UtensilsCrossed, features: ["poi.business"] },
  { key: "rail", label: "Trains", Icon: TrainFront, features: ["transit.station.rail", "transit.line"] },
  { key: "airport", label: "Airports", Icon: Plane, features: ["transit.station.airport"] },
];

/** Legs that actually have coordinates, in travel order — the basis of the route line. */
function routeLegs(legs: Leg[]): Leg[] {
  return legs
    .filter((l) => l.lat != null && l.lng != null)
    .slice()
    .sort((a, b) => a.seq - b.seq);
}

/** What the map itself is given, whichever library draws it (GoogleMaps.tsx, LeafletMaps.tsx). */
export type TripMapPartProps = {
  tripId: number;
  theme: "light" | "dark";
  /** Where it opens, before it frames fitPoints: every pinned place plus every located city. */
  center: { lat: number; lng: number };
  fitPoints: { lat: number; lng: number }[];
  places: Place[];
  selected: Place | null;
  /** The cities in travel order; empty while the route is hidden. */
  route: Leg[];
  myLocation: { lat: number; lng: number } | null;
  pending: { lat: number; lng: number } | null;
  jumpNonce: number;
  onPick: (lat: number, lng: number) => void;
  onSelect: (id: number | null) => void;
  card: (p: Place) => ReactNode;
  // Google only: its own layers, and the locate button that sits on the map.
  styles: google.maps.MapTypeStyle[];
  locate: () => void;
  locating: boolean;
};

const PARTS: MapParts<TripMapPartProps> = {
  google: lazyPage(() => import("./GoogleMaps").then((m) => ({ default: m.GoogleTripMap }))),
  leaflet: lazyPage(() => import("./LeafletMaps").then((m) => ({ default: m.LeafletTripMap }))),
};
// This file is only fetched for Places, which always shows the map: get the library now rather
// than after the page's first render (or, when Places is fetched in the background, with it).
if (navigator.onLine !== false) preloadMap(PARTS);

export default function TripMap({
  detail, refresh, gmapsKey, llmReady, generatePlan, theme, selectedId, onSelect,
  jumpNonce, onJump,
}: {
  detail: TripDetail;
  refresh: () => Promise<void>;
  gmapsKey: string | null;
  llmReady: boolean;
  generatePlan: () => Promise<void>;
  theme: "light" | "dark";
  selectedId: number | null;
  onSelect: (id: number | null) => void;
  /** Bumped by the parent (card double-click) to request an explicit recentre. */
  jumpNonce: number;
  onJump: () => void;
}) {
  const { trip, legs, places } = detail;
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [pending, setPending] = useState<Pending | null>(null);
  const [chosenLeg, setPendingLeg] = useState<number | "">("");
  const pendingLeg = legs.some((l) => l.id === chosenLeg) ? chosenLeg : ""; // not a city deleted since
  const [searching, setSearching] = useState(false);
  const [gateOpen, setGateOpen] = useState(false);
  const [showRoute, setShowRoute] = useState(true);
  const [poi, setPoi] = useState<Record<PoiKey, boolean>>({
    attractions: false, shopping: false, food: false, rail: false, airport: false,
  });
  const [myLocation, setMyLocation] = useState<{ lat: number; lng: number } | null>(null);
  const [locating, setLocating] = useState(false);
  const [locateError, setLocateError] = useState<string | null>(null);

  function locate() {
    if (!navigator.geolocation) {
      setLocateError("This browser can't share a location.");
      return;
    }
    setLocating(true);
    setLocateError(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setMyLocation({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        setLocating(false);
      },
      (err) => {
        setLocating(false);
        setLocateError(
          err.code === err.PERMISSION_DENIED
            ? "Location permission denied."
            : "Couldn't get your location."
        );
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }

  // Google draws its own POI icons by default, which clutter a map whose point is the
  // trip's own pins. Hide the lot, then switch back on only the categories asked for.
  const mapStyles = useMemo(() => {
    const styles: google.maps.MapTypeStyle[] = [
      { featureType: "poi", stylers: [{ visibility: "off" }] },
      { featureType: "transit", stylers: [{ visibility: "off" }] },
    ];
    for (const layer of POI_LAYERS) {
      if (!poi[layer.key]) continue;
      for (const f of layer.features) styles.push({ featureType: f, stylers: [{ visibility: "on" }] });
    }
    return styles;
  }, [poi]);

  const library = useMapLibrary();
  const keyRefused = useKeyRefused();
  const placesWithCoords = useMemo(() => places.filter((p) => p.lat != null && p.lng != null), [places]);
  const selected = placesWithCoords.find((p) => p.id === selectedId) || null;
  const route = useMemo(() => routeLegs(legs), [legs]);
  const routePath = useMemo(
    () => route.map((l) => ({ lat: l.lat as number, lng: l.lng as number })),
    [route]
  );

  // Everything worth framing: every pinned place plus every located leg city.
  const fitPoints = useMemo(() => [
    ...placesWithCoords.map((p) => ({ lat: p.lat as number, lng: p.lng as number })),
    ...routePath,
  ], [placesWithCoords, routePath]);

  const center = fitPoints.length
    ? { lat: fitPoints[0].lat, lng: fitPoints[0].lng }
    : { lat: 35, lng: 130 };

  async function search() {
    const q = query.trim();
    if (!q) return;
    // A pasted Google Maps link is handled locally, no geocoder needed.
    const coords = parseGmapsUrl(q);
    if (coords) {
      setPending({ ...coords, name: "Pinned from Google Maps link" });
      setResults([]);
      return;
    }
    setSearching(true);
    try {
      if (gmapsKey) {
        const r = await api.get<any[]>(`/gplaces/search?q=${encodeURIComponent(q)}`);
        setResults(r.map((p) => ({
          name: p.name, address: p.address, lat: p.lat, lng: p.lng,
          google_place_id: p.place_id, photo_ref: p.photo_ref,
        })));
      } else {
        const res = await fetch(
          `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`,
          { headers: { accept: "application/json" } }
        );
        const rows: { display_name: string; lat: string; lon: string }[] = await res.json();
        setResults(rows.map((r) => ({
          name: r.display_name.split(",")[0], address: r.display_name,
          lat: parseFloat(r.lat), lng: parseFloat(r.lon),
        })));
      }
    } finally {
      setSearching(false);
    }
  }

  async function addPending() {
    if (!pending) return;
    if (trip.stage === "planned") { setGateOpen(true); return; }
    await doAdd();
  }

  async function onGateChoice(c: PlanGateChoice) {
    setGateOpen(false);
    if (c === "cancel") return;
    await doAdd();
    if (c === "add_regen") await generatePlan();
  }

  async function doAdd() {
    if (!pending) return;
    await api.add(`/trips/${trip.id}/places`, {
      name: pending.name || "Unnamed place",
      lat: pending.lat,
      lng: pending.lng,
      google_place_id: pending.google_place_id || "",
      photo_ref: pending.photo_ref || "",
      leg_id: pendingLeg === "" ? guessLeg(pending.lat, pending.lng) : pendingLeg,
    });
    // Not a pin dropped while this one was saved. This one, given another name meanwhile, is saved as it was.
    setPending((p) => (p?.lat === pending.lat && p.lng === pending.lng ? null : p));
    setResults([]);
    setQuery("");
    await refresh();
  }

  /** Assign the nearest leg city when the user didn't pick one. */
  function guessLeg(lat: number, lng: number): number | null {
    let best: { id: number; d: number } | null = null;
    for (const l of legs) {
      // Along the globe: on a map panned across the date line a tap in Honolulu comes in as 202, not
      // -158 (the server puts it back in range), and in plain degrees Tokyo was nearer.
      const d = haversineKm({ lat, lng }, l);
      if (d != null && (!best || d < best.d)) best = { id: l.id, d };
    }
    return best?.id ?? null;
  }

  const legName = new Map(legs.map((l) => [l.id, l.city]));
  const card = (p: Place) => <PlaceCard p={p} city={legName.get(p.leg_id ?? -1) || null} onJump={onJump} />;

  return (
    <div className="trip-map">
      <ConfirmPlanDialog open={gateOpen} llmReady={llmReady} onChoose={onGateChoice} />

      <div className="map-controls">
        <div className="search-row">
          <input
            dir="auto"
            placeholder={gmapsKey ? "Search Google Maps (English)…" : "Search place, or paste a Google Maps link…"}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && search()}
          />
          <button className="primary" onClick={search} disabled={searching}>{searching ? "…" : "Search"}</button>
        </div>

        {/* Trip-relevant map layers. Google-only: these drive its POI styling, which the
            OpenStreetMap fallback has no equivalent for. */}
        {library === "google" && (
          <div className="poi-chips">
            {POI_LAYERS.map((l) => (
              <button
                key={l.key}
                className={`chip-toggle${poi[l.key] ? " active" : ""}`}
                aria-pressed={poi[l.key]}
                title={`Show ${l.label.toLowerCase()} on the map`}
                onClick={() => setPoi((p) => ({ ...p, [l.key]: !p[l.key] }))}
              >
                <l.Icon size={13} /> {l.label}
              </button>
            ))}
          </div>
        )}
        {locateError && <p className="hint" style={{ color: "var(--danger)" }}>{locateError}</p>}
        {results.map((r, i) => (
          <button key={i} className="result" dir="auto"
            onClick={() => {
              if (r.lat == null || r.lng == null) return;
              setPending({ lat: r.lat, lng: r.lng, name: r.name, google_place_id: r.google_place_id, photo_ref: r.photo_ref });
              setResults([]);
            }}>
            <MapPin size={13} /> <strong>{r.name}</strong>
            <span className="hint"> {r.address}</span>
          </button>
        ))}
        {pending && (
          <div className="pending-card">
            <strong>Add place to trip</strong>
            <input dir="auto" aria-label="Name" value={pending.name} onChange={(e) => setPending({ ...pending, name: e.target.value })} />
            <select value={pendingLeg} aria-label="City" onChange={(e) => setPendingLeg(e.target.value === "" ? "" : Number(e.target.value))}>
              <option value="">City: auto (nearest leg)</option>
              {legs.map((l) => <option key={l.id} value={l.id}>{l.city}</option>)}
            </select>
            <div className="row">
              <button className="primary" onClick={addPending}>Add place</button>
              <button onClick={() => setPending(null)}>Cancel</button>
            </div>
          </div>
        )}
        {keyRefused && (
          <div className="alert icon-line">
            <TriangleAlert size={14} /> Google didn't accept the Maps key, so this is OpenStreetMap. Usually "Maps JavaScript API"
            isn't switched on for the key, or its billing or website limits block it. Whoever runs this server
            can fix that; then reload the app. <button className="inline" onClick={reloadApp}>Reload</button>
          </div>
        )}
      </div>

      <div className="map-frame">
        <MapPart parts={PARTS} box="map" crashed="The map couldn't be shown for this trip." map={{
          tripId: trip.id, theme, center, fitPoints, places: placesWithCoords, selected, route: showRoute ? route : [],
          myLocation, pending, jumpNonce, onPick: (lat, lng) => setPending({ lat, lng, name: "" }), onSelect, card,
          styles: mapStyles, locate, locating,
        }} />
      </div>

      <div className="map-legend-bar">
        <ul className="legend">
          {Object.entries(CATEGORY_COLORS).map(([k, c]) => (
            <li key={k}><span className="dot" style={{ background: c }} /> {k}</li>
          ))}
          {routePath.length > 1 && (
            <li><span className="dot route" /> route</li>
          )}
        </ul>
        <div className="map-legend-actions">
          {routePath.length > 1 && (
            <label className="row nowrap" style={{ gap: 6 }}>
              <input type="checkbox" checked={showRoute} onChange={(e) => setShowRoute(e.target.checked)} />
              <span className="hint">Show route</span>
            </label>
          )}
          {/* The Google build gets this from the locate control on the map itself. */}
          {library === "leaflet" && (
            <button className="small btn-icon" onClick={locate} disabled={locating}>
              <LocateFixed size={13} /> {locating ? "Locating…" : "My location"}
            </button>
          )}
          <span className="hint">Click the map to pin a new place.</span>
        </div>
      </div>
    </div>
  );
}

function PlaceCard({ p, city, onJump }: { p: Place; city: string | null; onJump?: () => void }) {
  return (
    <div className={`place-card${p.photo_ref ? " has-photo" : ""}`}>
      {p.photo_ref && <img className="place-photo" src={`/api/places/${p.id}/photo`} alt={p.name} />}
      <div className="place-card-body">
        <div className="place-card-title" dir="auto"><strong>{p.name}</strong></div>
        <div className="place-card-meta">
          {city ? `${city} · ` : ""}{p.category} · ~{p.duration_min}min · {p.priority}
          {p.status === "dropped" ? " · DROPPED" : ""}
        </div>
        {p.notes && <div className="place-card-notes" dir="auto">{p.notes}</div>}
        <div className="place-card-actions">
          {onJump && (
            <button className="place-card-jump btn-icon" onClick={onJump}>
              <LocateFixed size={12} /> Jump to location
            </button>
          )}
          <a className="icon-line" href={gmapsLink(p)} target="_blank" rel="noreferrer">
            Open in Google Maps <ExternalLink size={11} />
          </a>
        </div>
      </div>
    </div>
  );
}
