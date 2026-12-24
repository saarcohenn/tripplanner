import { Suspense, useCallback, useEffect, useState } from "react";
import { MapPinOff } from "lucide-react";
import { looksOffline, type LazyPage } from "../lazyPage";
import { useMapLibrary, whenMapLibrary, type MapLibrary } from "../mapLibrary";
import { reloadApp } from "../planStore";
import ErrorBoundary from "./ErrorBoundary";

/** The same map drawn with each library, each in the library's own file. */
export type MapParts<P> = Record<MapLibrary, LazyPage<P>>;

/** Start downloading the one that will be used. Opening the map reports a failure. */
export function preloadMap<P>(parts: MapParts<P>): void {
  whenMapLibrary((library) => { parts[library].preload().catch(() => {}); });
}

/**
 * A map inside a page. It downloads only the library it will use, and a map that can't load costs
 * the map, not the page. Until its code is here (and until the server has said whether there's a
 * Google key), an empty box the map's size holds what's below in place.
 *
 * box: the class of that box. crashed: what to say if the map itself breaks. resetKey: another
 * value gives a map that broke one more try.
 */
export default function MapPart<P extends object>({ parts, map, box, crashed, resetKey }: {
  parts: MapParts<P>; map: P; box: string; crashed: string; resetKey?: unknown;
}) {
  const library = useMapLibrary();
  // Once a download that failed has worked after all, the boundary starts over (its key).
  const [loads, setLoads] = useState(0);
  const loaded = useCallback(() => setLoads((n) => n + 1), []);
  const empty = <div className={box} aria-busy="true" />;
  if (!library) return empty;
  const Part = parts[library];
  return (
    <ErrorBoundary key={`${library}:${loads}`} resetKey={resetKey}
      fallback={(error) => <MapNotLoaded error={error} part={Part} box={box} crashed={crashed} onLoaded={loaded} />}>
      <Suspense fallback={empty}><Part {...map} /></Suspense>
    </ErrorBoundary>
  );
}

/**
 * The map couldn't be shown. With a connection, that's one of two things:
 * - Its code didn't arrive (ChunkLoadError): the signal dropped as it was opened, or a deploy
 *   replaced the file. Nothing else would try again (a failed download stays failed until asked,
 *   lazyPage.tsx, and a map never reloads the app, where an edit may be unsaved), so this does:
 *   by itself when it's shown with a connection or the connection comes back, and on a tap. Only
 *   a download that worked starts the map over, and from then on it renders from the loaded code.
 * - The map broke after its code had loaded. Trying again would only break it again (a retry here
 *   once remounted it in a loop, about a hundred crashes a second), so it says so and stops. In
 *   Plan another day gets one more try (resetKey), so it speaks of this day, and doesn't send
 *   anyone to reload: Plan opens on today, so a stop that breaks today's map breaks it again.
 */
function MapNotLoaded({ error, part, box, crashed, onLoaded }: {
  error: Error; part: { preload: () => Promise<void> }; box: string; crashed: string; onLoaded: () => void;
}) {
  const [trying, setTrying] = useState(false);
  // ErrorBoundary re-renders this as the connection changes while the code is missing.
  const offline = looksOffline();
  const missing = error.name === "ChunkLoadError";
  const retry = useCallback(() => {
    setTrying(true);
    part.preload().then(onLoaded, () => setTrying(false));
  }, [part, onLoaded]);
  useEffect(() => { if (missing && !offline) retry(); }, [missing, offline, retry]);
  return (
    <div className={`${box} empty`}>
      <p className="hint icon-line">
        <MapPinOff size={14} />{" "}
        {offline ? "The map needs a connection."
          : missing ? "The map didn't load. If TripPlanner was just updated, reloading the app gets it."
          : crashed}
      </p>
      {missing && !offline && (
        <div className="row">
          <button onClick={retry} disabled={trying}>{trying ? "Trying…" : "Try again"}</button>
          <button onClick={reloadApp}>Reload</button>
        </div>
      )}
    </div>
  );
}
