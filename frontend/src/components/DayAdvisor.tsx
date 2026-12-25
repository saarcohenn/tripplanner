import { useEffect, useRef, useState } from "react";
import {
  BedDouble, Clock, CloudOff, Flame, Hourglass, RefreshCw, Sparkles, Sunrise, TrainFront, TriangleAlert,
  Wallet, Wind,
} from "lucide-react";
import { api, peek } from "../api";
import { connection, OfflineError, readOnly, useConnection } from "../connection";
import { planStore } from "../planStore";
import type { DayAdvice, DayAdviceResult, PlanDay } from "../types";

const POINT_ICON: Record<string, typeof Flame> = {
  overload: Flame, early_wake: Sunrise, rest_needed: BedDouble, transit_heavy: TrainFront,
  gap: Wind, timing: Clock, budget: Wallet,
};

const LOAD_LABEL: Record<string, string> = {
  light: "Light day", comfortable: "Comfortable", full: "Full day", "too much": "Too much",
};

/**
 * The advisor for the day you are looking at.
 *
 * The trip-wide review is the right thing to read once and the wrong thing to have open while you
 * move items around — twenty-one days of notes to find the one about Tuesday. This asks about
 * Tuesday, is capped at three points server-side, and knows when the day has changed underneath it.
 */
export default function DayAdvisor({ tripId, day, llmReady }: {
  tripId: number;
  day: PlanDay;
  llmReady: boolean;
}) {
  const [advice, setAdvice] = useState<DayAdvice | null>(null);
  const [stale, setStale] = useState(false);
  const [at, setAt] = useState<string | null>(null);
  // The day being read, not just "busy": another one may be open by the time the answer comes.
  const [reading, setReading] = useState<string | null>(null);
  const busy = reading === day.id;
  const openDay = useRef(day.id);
  openDay.current = day.id;
  const [error, setError] = useState<string | null>(null);
  // Read-only, the read on screen is the one kept for the road; asking again needs a connection.
  const conn = useConnection();
  const ro = readOnly(conn);
  const unavailable = ro ? " unavailable" : "";
  // Offline, and this day's read isn't in the copy (a day's read is kept once it has been opened
  // with signal). Asked for again once the connection is back.
  const [notKept, setNotKept] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => { if (notKept && !conn.offline) setAttempt((n) => n + 1); }, [notKept, conn.offline]);

  // Re-fetch per day, cleared first so one day's read never sits under another day's heading.
  useEffect(() => {
    let live = true;
    setAdvice(null);
    setStale(false);
    setAt(null);
    setError(null);
    setNotKept(false);
    peek<DayAdviceResult>(`/trips/${tripId}/plan/day-advice?day_id=${encodeURIComponent(day.id)}`)
      .then((r) => { if (live) { setAdvice(r.advice); setStale(r.stale); setAt(r.generated_at); } })
      .catch((e) => { if (live && e instanceof OfflineError && connection.get().offline) setNotKept(true); /* else: no read yet, the normal case */ });
    return () => { live = false; };
  }, [tripId, day.id, attempt]);

  async function run(refresh: boolean) {
    if (readOnly(connection.get())) return connection.blocked();
    const asked = day.id;
    setReading(asked);
    setError(null);
    try {
      await planStore(tripId).save(); // it reads what's saved
      const r = await api.post<DayAdviceResult>(`/trips/${tripId}/plan/day-advice`, { day_id: asked, refresh });
      if (openDay.current !== asked) return;
      setAdvice(r.advice);
      setStale(r.stale);
      setAt(r.generated_at);
    } catch (e: any) {
      if (openDay.current === asked) setError(e.message);
    } finally {
      setReading((cur) => (cur === asked ? null : cur));
    }
  }

  return (
    <section className="day-advice">
      <div className="row spread">
        <h3 className="icon-line"><Sparkles size={14} className="ai-mark" /> This day</h3>
        {advice && (
          <button className={`small btn-icon${unavailable}`} aria-disabled={ro || undefined}
            onClick={() => run(true)} disabled={!llmReady || busy}>
            <RefreshCw size={12} /> {busy ? "…" : "Re-read"}
          </button>
        )}
      </div>

      {busy && !advice && (
        <p className="hint icon-line"><Hourglass size={13} className="spin-slow" /> Reading {day.date}…</p>
      )}
      {error && <div className="alert small icon-line"><TriangleAlert size={12} /> {error}</div>}

      {!advice && !busy && notKept && (
        <p className="hint icon-line">
          <CloudOff size={13} aria-hidden="true" /> This day's review isn't saved on this phone. Open the day once with signal to keep it.
        </p>
      )}

      {!advice && !busy && !notKept && (
        <>
          <p className="hint">
            Nothing read for this day yet. It looks at this day alone — how full it is, what the order
            costs you in travel, whether the morning works — and says at most three things.
          </p>
          <button className={`primary btn-icon${unavailable}`} aria-disabled={ro || undefined}
            onClick={() => run(false)} disabled={!llmReady || busy}
            title={llmReady ? "" : "Add an LLM key in Profile first"}>
            <Sparkles size={14} className="ai-mark" /> Review this day
          </button>
        </>
      )}

      {advice && (
        <>
          {stale && (
            <div className="alert small icon-line">
              <TriangleAlert size={12} />
              <span className="grow">This day has changed since — the read below is of the old version.</span>
            </div>
          )}
          <div className={`day-load load-${(advice.load || "").replace(/\s+/g, "-")}`}>
            {LOAD_LABEL[advice.load] || "Read"}
          </div>
          {advice.verdict && <p dir="auto">{advice.verdict}</p>}
          {advice.points.length === 0 ? (
            <p className="hint">Nothing else to flag on this one.</p>
          ) : (
            advice.points.map((pt, i) => {
              const Icon = POINT_ICON[pt.type] || TriangleAlert;
              return (
                <div className={`alert small type-${pt.type}`} key={i}>
                  <Icon size={12} /> <span dir="auto">{pt.message}</span>
                </div>
              );
            })
          )}
          {at && <p className="hint">Read {at} UTC.</p>}
        </>
      )}
    </section>
  );
}
