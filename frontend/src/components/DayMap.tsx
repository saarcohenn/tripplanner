import { lazyPage } from "../lazyPage";
import MapPart, { preloadMap, type MapParts } from "./MapPart";

/** One located stop in the day, already numbered in visiting order. */
export type DayStop = { key: string; lat: number; lng: number; label: string; title: string; color: string };

export type DayMapProps = {
  stops: DayStop[];
  theme: "light" | "dark";
  selectedKey: string | null;
  onSelect: (key: string) => void;
  /** Another day reframes the map. */
  fitKey: string;
};

// No reload key: a map file that fails must not reload the app from inside Plan, where an edit may
// be unsaved (lazyPage.tsx).
const PARTS: MapParts<DayMapProps> = {
  google: lazyPage(() => import("./GoogleMaps").then((m) => ({ default: m.GoogleDayMap }))),
  leaflet: lazyPage(() => import("./LeafletMaps").then((m) => ({ default: m.LeafletDayMap }))),
};
export const preloadDayMap = () => preloadMap(PARTS);

/**
 * The day's own route: just the stops that have coordinates, in the order they're scheduled.
 * Read-only on purpose — adding and moving places happens on the Places tab's full map, this one
 * is for seeing whether today's order makes geographic sense. Needs at least one stop: for a day
 * with none, PlanTab shows its own note rather than download a map library for one sentence.
 * A stop that crashed the map on one day doesn't hide it on all: another day gets one more try.
 */
export default function DayMap(props: DayMapProps) {
  return <MapPart parts={PARTS} map={props} box="day-map" resetKey={props.fitKey} crashed="The map couldn't be shown for this day." />;
}
