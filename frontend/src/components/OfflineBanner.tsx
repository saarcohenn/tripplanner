import { useEffect, useState } from "react";
import { Check, CloudOff, RefreshCw } from "lucide-react";
import { relativeTime, useMinuteClock } from "../clock";
import { useConnection } from "../connection";

/**
 * Says when what's on screen is the copy kept for the road: offline, and how old the copy is, or
 * back online while the copy is being replaced. Nothing shows otherwise. It is also the one place
 * where every control that can't work right now explains itself: a tap on one changes its second
 * line for a few seconds (connection.blocked()). It sits in the banner stack above the scrolling
 * page, so it stays in view while you read.
 */
export default function OfflineBanner({ onRetry }: { onRetry: () => Promise<void> }) {
  const { offline, copyFrom, nudge, unsure, addedBefore } = useConnection();
  const clock = useMinuteClock();
  const [nudged, setNudged] = useState(false);
  useEffect(() => {
    if (!nudge) return;
    setNudged(true);
    const t = window.setTimeout(() => setNudged(false), 5000);
    return () => window.clearTimeout(t);
  }, [nudge]);
  // A change sent with no answer back: said until the connection is back, when the page shows
  // whether it was saved.
  const [unsureShown, setUnsureShown] = useState(false);
  useEffect(() => { if (unsure) { setUnsureShown(true); setNudged(false); } }, [unsure]);
  useEffect(() => { if (!offline) setUnsureShown(false); }, [offline]);

  const [repeated, setRepeated] = useState(false);
  useEffect(() => {
    if (!addedBefore) return;
    setRepeated(true);
    const t = window.setTimeout(() => setRepeated(false), 8000);
    return () => window.clearTimeout(t);
  }, [addedBefore]);

  if (!offline && copyFrom == null) return repeated ? <AddedBeforeNotice key={addedBefore} /> : null;
  return (
    <OfflineNotice offline={offline} savedAt={copyFrom} now={clock} nudged={nudged} unsure={unsureShown}
      nudge={nudge + unsure} onRetry={onRetry} />
  );
}

/** The live region is on the page a moment before its first words, so they are announced too: a
    region that arrives with its text already in it often isn't. */
function useSpeak(): boolean {
  const [speak, setSpeak] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setSpeak(true), 50);
    return () => window.clearTimeout(t);
  }, []);
  return speak;
}

/**
 * For 8 s after something was added again that was there since the first time (that answer was
 * lost). Nothing was added now, which someone who did want a second one has to be told.
 */
export function AddedBeforeNotice() {
  const speak = useSpeak();
  return (
    <div className="banner busy icon-line">
      <Check size={14} aria-hidden="true" />
      <span role="status">{speak ? "Already saved the first time. Nothing was added twice." : "\u00a0"}</span>
    </div>
  );
}

/**
 * The notice itself, from plain values (the kitchen sink shows each state with it). A state, not
 * an error: the busy banner's ink tint with an icon and a word, never stamp red (nothing is wrong
 * with the trip) and never amber (that means "now"). The copy's age is relative, like every stamp
 * in the app, with the exact time in the title.
 */
export function OfflineNotice({ offline, savedAt, now = new Date(), nudged = false, unsure = false, nudge = 0, onRetry }: {
  /** false: back online, still showing the copy until the live trip replaces it. */
  offline: boolean;
  /** When the copy of what's on screen was saved; null when nothing on screen came from the copy. */
  savedAt: number | null;
  now?: Date;
  /** Something that needs the network was just tapped (nothing was sent). */
  nudged?: boolean;
  /** A change went out and no answer came back, so it may or may not have been saved. */
  unsure?: boolean;
  nudge?: number;
  onRetry?: () => Promise<void>;
}) {
  const [trying, setTrying] = useState(false);
  const speak = useSpeak();
  const saved = savedAt != null ? new Date(savedAt) : null;
  const ago = saved ? relativeTime(saved, now) : "";
  function retry() {
    if (trying || !onRetry) return;
    setTrying(true);
    void onRetry().finally(() => setTrying(false));
  }

  return (
    <div className="banner offline">
      {offline ? <CloudOff size={15} aria-hidden="true" /> : <RefreshCw size={15} aria-hidden="true" />}
      <div className="grow">
        <div>
          {offline ? <strong>Offline</strong> : <><strong>Back online</strong> · updating…</>}
          {offline && saved && (
            <> · saved{" "}
              <time dateTime={saved.toISOString()} title={saved.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}>
                {/ago$|^just now$|^yesterday$/.test(ago) ? ago : `on ${ago}`}
              </time>
            </>
          )}
        </div>
        {/* The live region is this line alone: the copy's age above changes every minute and
            mustn't be read out each time, while a change of state and a tap's explanation are.
            Keyed by the tap count, so a screen reader announces the same words again. */}
        <div role="status">
          <div className="banner-sub" key={nudge}>
            {!speak ? "\u00a0" : offline
              ? (nudged ? "Needs a connection. Nothing changed."
                : unsure ? "Couldn't confirm that change. Check it once you're back online."
                : "Read-only until you're back online.")
              : (nudged ? "Wait for the update. Nothing changed." : "Read-only until it's up to date.")}
          </div>
        </div>
      </div>
      {/* An installed iPhone app has no reload and no pull-to-refresh: this is the way back. */}
      {offline && onRetry && (
        <button className="inline banner-retry" onClick={retry}>{trying ? "Trying…" : "Retry"}</button>
      )}
    </div>
  );
}
