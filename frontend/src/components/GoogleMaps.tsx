import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  APIProvider, Map as GMap, Marker, InfoWindow, Polyline, MapControl, ControlPosition, ColorScheme, useMap,
} from "@vis.gl/react-google-maps";
import { LocateFixed, Settings } from "lucide-react";
import type { Place } from "../types";
import { CATEGORY_COLORS, ROUTE_COLOR, STOP_COLOR } from "../mapColors";
import { googleFailed, mapsKey } from "../mapLibrary";
import { useEscape } from "../popups";
import type { DayMapProps } from "./DayMap";
import type { TripMapPartProps } from "./TripMap";

// Both maps as Google draws them, when the server has a key. The Leaflet versions are in
// LeafletMaps.tsx. Google refusing the key arrives through a global (mapLibrary.ts); its script not
// loading (blocked, no route to Google) arrives here, and used to leave an empty box for good.

const CIRCLE_PATH = "M 0,-8 a 8,8 0 1,0 0.001,0 z";
const DASHES = (repeat: string) => [{ icon: { path: "M 0,-1 0,1", strokeOpacity: 0.9, strokeWeight: 3, scale: 3 }, offset: "0", repeat }];
// On a phone, Google's own buttons at the 44px touch-target size (its default is 40px); desktop
// keeps Google's default.
const controlSize = () => (window.matchMedia("(max-width: 768px)").matches ? 44 : undefined);

const scriptFailed = () => googleFailed("script");
function Google({ children }: { children: ReactNode }) {
  return <APIProvider apiKey={mapsKey()} language="en" onError={scriptFailed}>{children}</APIProvider>;
}

/** Refit whenever the day changes — a day map has one job, showing today, so it always reframes. */
function FitDay({ stops, fitKey }: Pick<DayMapProps, "stops" | "fitKey">) {
  const map = useMap();
  useEffect(() => {
    if (!map || stops.length === 0) return;
    if (stops.length === 1) {
      map.setCenter({ lat: stops[0].lat, lng: stops[0].lng });
      map.setZoom(14);
      return;
    }
    const bounds = new google.maps.LatLngBounds();
    for (const s of stops) bounds.extend({ lat: s.lat, lng: s.lng });
    map.fitBounds(bounds, 48);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, fitKey, stops.length]);
  return null;
}

export function GoogleDayMap({ stops, theme, selectedKey, onSelect, fitKey }: DayMapProps) {
  return (
    <div className="day-map">
      <Google>
        <GMap
          style={{ width: "100%", height: "100%" }}
          defaultCenter={{ lat: stops[0].lat, lng: stops[0].lng }}
          defaultZoom={13}
          gestureHandling="cooperative"
          colorScheme={theme === "dark" ? ColorScheme.DARK : ColorScheme.LIGHT}
          disableDefaultUI
          zoomControl
          controlSize={controlSize()}
          styles={[
            { featureType: "poi", stylers: [{ visibility: "off" }] },
            { featureType: "transit", elementType: "labels.icon", stylers: [{ visibility: "off" }] },
          ]}
        >
          <FitDay stops={stops} fitKey={fitKey} />
          {stops.length > 1 && (
            <Polyline
              path={stops.map((s) => ({ lat: s.lat, lng: s.lng }))}
              strokeColor={ROUTE_COLOR[theme]} strokeOpacity={0} icons={DASHES("12px")}
            />
          )}
          {stops.map((s) => (
            <Marker
              key={s.key}
              position={{ lat: s.lat, lng: s.lng }}
              title={s.title}
              zIndex={s.key === selectedKey ? 10 : 2}
              onClick={() => onSelect(s.key)}
              label={{ text: s.label, color: "#ffffff", fontSize: "11px", fontWeight: "700" }}
              icon={{
                path: CIRCLE_PATH,
                fillColor: s.color,
                fillOpacity: 1,
                strokeColor: "#ffffff",
                strokeWeight: s.key === selectedKey ? 3 : 1.5,
                scale: s.key === selectedKey ? 1.7 : 1.3,
              }}
            />
          ))}
        </GMap>
      </Google>
    </div>
  );
}

type MapTypeId = "roadmap" | "satellite" | "terrain";
const MAP_TYPES: { id: MapTypeId; label: string }[] = [
  { id: "roadmap", label: "Map" },
  { id: "satellite", label: "Satellite" },
  { id: "terrain", label: "Terrain" },
];

function markerScale(p: Place, selected: boolean): number {
  if (selected) return 1.7;
  return p.priority === "must" ? 1.2 : 0.9;
}

/** Frame the whole trip on load and whenever the trip changes. */
function FitTrip({ points, tripId }: { points: { lat: number; lng: number }[]; tripId: number }) {
  const map = useMap();
  useEffect(() => {
    if (!map || points.length === 0) return;
    if (points.length === 1) {
      map.setCenter(points[0]);
      map.setZoom(11);
      return;
    }
    const bounds = new google.maps.LatLngBounds();
    for (const p of points) bounds.extend(p);
    map.fitBounds(bounds, 64);
    // Depends on tripId, not `points`: refitting on every place edit would yank the
    // viewport out from under someone who has panned somewhere deliberately.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, tripId]);
  return null;
}

/**
 * Recentre on the selected place — but only when a jump is explicitly asked for
 * (double-click, or the button in the info window). Selecting a place just opens its card;
 * moving the map on every selection kept yanking the view away mid-browse.
 */
function JumpToSelected({ place, nonce }: { place: Place | null; nonce: number }) {
  const map = useMap();
  useEffect(() => {
    if (!map || nonce === 0 || !place || place.lat == null || place.lng == null) return;
    map.panTo({ lat: place.lat, lng: place.lng });
    map.setZoom(15);
    // Keyed on the nonce alone: adding `place` would re-fire this on plain selection changes,
    // which is exactly the jumping behaviour being removed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, nonce]);
  return null;
}

/** Ease to the browser-reported position once it arrives. */
function PanToLocation({ at }: { at: { lat: number; lng: number } | null }) {
  const map = useMap();
  useEffect(() => {
    if (!map || !at) return;
    map.panTo(at);
    map.setZoom(14);
  }, [map, at]);
  return null;
}

export function GoogleTripMap({
  tripId, theme, center, fitPoints, places, selected, route, myLocation, pending, jumpNonce, onPick, onSelect, card,
  styles, locate, locating,
}: TripMapPartProps) {
  const [mapTypeId, setMapTypeId] = useState<MapTypeId>("roadmap");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsRef = useRef<HTMLDivElement>(null);
  const settingsBtnRef = useRef<HTMLButtonElement>(null);
  useEscape(settingsOpen, () => setSettingsOpen(false), settingsBtnRef);

  useEffect(() => {
    function onDocMouseDown(e: MouseEvent) {
      if (settingsRef.current && !settingsRef.current.contains(e.target as Node)) setSettingsOpen(false);
    }
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, []);

  return (
    <Google>
      <GMap
        style={{ flex: 1 }}
        defaultCenter={center}
        defaultZoom={6}
        gestureHandling="greedy"
        // Native light/dark map tiles, so the map stops being a bright slab at night.
        colorScheme={theme === "dark" ? ColorScheme.DARK : ColorScheme.LIGHT}
        mapTypeId={mapTypeId}
        styles={styles}
        // Google's own Map/Satellite pill sits half-rounded against the frame and can't
        // be restyled — replaced by the settings panel in the bottom-right corner below.
        mapTypeControl={false}
        controlSize={controlSize()}
        // Pin the rest to fixed corners explicitly — otherwise Google Maps mirrors this
        // layout for RTL browser locales (e.g. Hebrew), scattering the buttons.
        zoomControlOptions={{ position: ControlPosition.RIGHT_BOTTOM }}
        fullscreenControlOptions={{ position: ControlPosition.TOP_RIGHT }}
        streetViewControlOptions={{ position: ControlPosition.RIGHT_BOTTOM }}
        onClick={(e) => {
          const ll = e.detail.latLng;
          if (ll) onPick(ll.lat, ll.lng);
          onSelect(null);
          setSettingsOpen(false);
        }}
      >
        <FitTrip points={fitPoints} tripId={tripId} />
        <JumpToSelected place={selected} nonce={jumpNonce} />
        <PanToLocation at={myLocation} />

        <MapControl position={ControlPosition.RIGHT_BOTTOM}>
          <div className="map-tools" ref={settingsRef}>
            {settingsOpen && (
              <div className="map-settings-panel">
                <div className="map-settings-head">Map type</div>
                {MAP_TYPES.map((t) => (
                  <button
                    key={t.id}
                    className={`map-settings-item${mapTypeId === t.id ? " active" : ""}`}
                    onClick={() => setMapTypeId(t.id)}
                  >{t.label}</button>
                ))}
              </div>
            )}
            <button
              className="map-tool-btn" title="Show my location" aria-label="Show my location"
              onClick={locate} disabled={locating}
            ><LocateFixed size={16} className={locating ? "pulse" : ""} /></button>
            <button
              ref={settingsBtnRef} className={`map-tool-btn${settingsOpen ? " active" : ""}`}
              title="Map settings" aria-label="Map settings" aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen((v) => !v)}
            ><Settings size={16} /></button>
          </div>
        </MapControl>

        {myLocation && (
          <Marker
            position={myLocation}
            title="Your location"
            zIndex={20}
            icon={{
              path: CIRCLE_PATH,
              fillColor: "#1a73e8",
              fillOpacity: 1,
              strokeColor: "#ffffff",
              strokeWeight: 3,
              scale: 1.1,
            }}
          />
        )}

        {route.length > 1 && (
          <Polyline
            path={route.map((l) => ({ lat: l.lat as number, lng: l.lng as number }))}
            strokeColor={ROUTE_COLOR[theme]} strokeOpacity={0} icons={DASHES("14px")}
          />
        )}

        {/* City stops, numbered in travel order. */}
        {route.map((l, i) => (
          <Marker
            key={`leg-${l.id}`}
            position={{ lat: l.lat as number, lng: l.lng as number }}
            title={`${i + 1}. ${l.city}`}
            label={{ text: String(i + 1), color: "#ffffff", fontSize: "11px", fontWeight: "700" }}
            zIndex={1}
            // No labelOrigin here: it would need `new google.maps.Point(...)`, and this
            // icon object is built during render — before the Maps script has defined
            // the `google` global. The default origin centres the digit anyway.
            icon={{
              path: CIRCLE_PATH,
              fillColor: STOP_COLOR,
              fillOpacity: 1,
              strokeColor: "#ffffff",
              strokeWeight: 2,
              scale: 1.5,
            }}
          />
        ))}

        {places.map((p) => (
          <Marker
            key={p.id}
            position={{ lat: p.lat as number, lng: p.lng as number }}
            title={p.name}
            zIndex={p.id === selected?.id ? 10 : 2}
            onClick={() => onSelect(p.id)}
            icon={{
              path: CIRCLE_PATH,
              fillColor: p.status === "dropped" ? "#7c7c7c" : CATEGORY_COLORS[p.category] || CATEGORY_COLORS.other,
              fillOpacity: p.status === "dropped" ? 0.35 : 0.95,
              strokeColor: "#ffffff",
              strokeWeight: p.id === selected?.id ? 3 : 1.5,
              scale: markerScale(p, p.id === selected?.id),
            }}
          />
        ))}

        {pending && <Marker position={{ lat: pending.lat, lng: pending.lng }} />}

        {selected && (
          <InfoWindow
            position={{ lat: selected.lat as number, lng: selected.lng as number }}
            onCloseClick={() => onSelect(null)}
          >
            {card(selected)}
          </InfoWindow>
        )}
      </GMap>
    </Google>
  );
}
