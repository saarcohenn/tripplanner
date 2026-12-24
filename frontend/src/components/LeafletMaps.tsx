import { useEffect } from "react";
import type { Map as LeafletMap } from "leaflet";
import {
  MapContainer, TileLayer, CircleMarker, Polyline, Popup, Tooltip, useMapEvents, useMap,
} from "react-leaflet";
import { CATEGORY_COLORS, ROUTE_COLOR, STOP_COLOR } from "../mapColors";
import type { DayMapProps } from "./DayMap";
import type { TripMapPartProps } from "./TripMap";

// Both maps as Leaflet draws them, with OpenStreetMap's tiles: when the server has no Google key,
// and when Google can't draw them (mapLibrary.ts). The Google versions are in GoogleMaps.tsx.

function Tiles() {
  // Leaflet finishes a zoom on a timer (250 ms, 40 for the wheel) that it doesn't cancel when the map goes
  // away. Leave the page half-way through one, and the timer found no map and threw ("_leaflet_pos").
  const map: any = useMap();
  useEffect(() => () => { map._animatingZoom = false; clearTimeout(map.scrollWheelZoom._timer); }, [map]);
  return (
    <TileLayer
      attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
      url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
    />
  );
}

/**
 * Moves the map to these points: one at the given zoom, several so that all fit. While a zoom is still
 * running Leaflet ignores a new view, so of two days tapped quickly the second kept the first one's view,
 * with its own stops far off the map: that zoom is ended first.
 */
function show(map: LeafletMap, points: { lat: number; lng: number }[], zoom: number, padding = 0) {
  if (points.length === 0) return;
  (map as any)._onZoomTransitionEnd();
  if (points.length === 1) map.setView([points[0].lat, points[0].lng], zoom);
  else map.fitBounds(points.map((p) => [p.lat, p.lng] as [number, number]), { padding: [padding, padding] });
}

/** Refit whenever the day changes — a day map has one job, showing today, so it always reframes. */
function FitDay({ stops, fitKey }: Pick<DayMapProps, "stops" | "fitKey">) {
  const map = useMap();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => show(map, stops, 14, 30), [map, fitKey, stops.length]);
  return null;
}

export function LeafletDayMap({ stops, theme, selectedKey, onSelect, fitKey }: DayMapProps) {
  return (
    <div className="day-map">
      <MapContainer center={[stops[0].lat, stops[0].lng]} zoom={13} className="map" scrollWheelZoom={false}>
        <Tiles />
        <FitDay stops={stops} fitKey={fitKey} />
        {stops.length > 1 && (
          <Polyline
            positions={stops.map((s) => [s.lat, s.lng] as [number, number])}
            pathOptions={{ color: ROUTE_COLOR[theme], weight: 3, dashArray: "8 8", opacity: 0.85 }}
          />
        )}
        {stops.map((s) => (
          <CircleMarker
            key={s.key}
            center={[s.lat, s.lng]}
            radius={s.key === selectedKey ? 13 : 10}
            eventHandlers={{ click: () => onSelect(s.key) }}
            pathOptions={{
              color: "#ffffff", weight: s.key === selectedKey ? 3 : 1.5,
              fillColor: s.color, fillOpacity: 0.95,
            }}
          >
            <Tooltip permanent direction="center" className="leg-pin-label">{s.label}</Tooltip>
          </CircleMarker>
        ))}
      </MapContainer>
    </div>
  );
}

function ClickCapture({ onClick }: { onClick: (lat: number, lng: number) => void }) {
  useMapEvents({ click: (e) => onClick(e.latlng.lat, e.latlng.lng) });
  return null;
}

function FitTrip({ points, tripId }: { points: { lat: number; lng: number }[]; tripId: number }) {
  const map = useMap();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => show(map, points, 11, 40), [map, tripId]);
  return null;
}

function JumpToSelected({ place, nonce }: { place: { lat: number | null; lng: number | null } | null; nonce: number }) {
  const map = useMap();
  useEffect(() => {
    if (nonce === 0 || !place || place.lat == null || place.lng == null) return;
    show(map, [{ lat: place.lat, lng: place.lng }], 15);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, nonce]);
  return null;
}

function PanToLocation({ at }: { at: { lat: number; lng: number } | null }) {
  const map = useMap();
  useEffect(() => {
    if (at) show(map, [at], 14);
  }, [map, at]);
  return null;
}

export function LeafletTripMap({
  tripId, theme, center, fitPoints, places, selected, route, myLocation, pending, jumpNonce, onPick, onSelect, card,
}: TripMapPartProps) {
  return (
    <MapContainer center={[center.lat, center.lng]} zoom={6} className="map">
      <Tiles />
      <ClickCapture onClick={onPick} />
      <FitTrip points={fitPoints} tripId={tripId} />
      <JumpToSelected place={selected} nonce={jumpNonce} />
      <PanToLocation at={myLocation} />
      {myLocation && (
        <CircleMarker
          center={[myLocation.lat, myLocation.lng]}
          radius={8}
          pathOptions={{ color: "#ffffff", weight: 3, fillColor: "#1a73e8", fillOpacity: 1 }}
        />
      )}

      {route.length > 1 && (
        <Polyline
          positions={route.map((l) => [l.lat, l.lng] as [number, number])}
          pathOptions={{ color: ROUTE_COLOR[theme], weight: 3, dashArray: "8 8", opacity: 0.85 }}
        />
      )}
      {route.map((l, i) => (
        <CircleMarker
          key={`leg-${l.id}`}
          center={[l.lat as number, l.lng as number]}
          radius={11}
          pathOptions={{ color: "#ffffff", weight: 2, fillColor: STOP_COLOR, fillOpacity: 1 }}
        >
          <Tooltip permanent direction="center" className="leg-pin-label">{i + 1}</Tooltip>
        </CircleMarker>
      ))}

      {places.map((p) => (
        <CircleMarker
          key={p.id}
          center={[p.lat as number, p.lng as number]}
          radius={p.id === selected?.id ? 13 : p.priority === "must" ? 9 : 7}
          eventHandlers={{ click: () => onSelect(p.id) }}
          pathOptions={{
            color: p.id === selected?.id ? "#ffffff" : (p.status === "dropped" ? "#7c7c7c" : CATEGORY_COLORS[p.category] || CATEGORY_COLORS.other),
            weight: p.id === selected?.id ? 3 : 1,
            fillColor: p.status === "dropped" ? "#7c7c7c" : CATEGORY_COLORS[p.category] || CATEGORY_COLORS.other,
            fillOpacity: p.status === "dropped" ? 0.25 : 0.8,
          }}
        >
          <Popup>{card(p)}</Popup>
        </CircleMarker>
      ))}
      {pending && (
        <CircleMarker center={[pending.lat, pending.lng]} radius={12} pathOptions={{ color: "#fff", dashArray: "4" }} />
      )}
    </MapContainer>
  );
}
