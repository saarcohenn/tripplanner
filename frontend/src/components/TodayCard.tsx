import { useMemo } from "react";
import { AlarmClock, ArrowRight, CalendarDays, Wallet } from "lucide-react";
import type { PlanDoc, TripDetail } from "../types";
import { fmtMoney } from "../currencies";
import { addMin, isoDate, legForDate, nowOrNext, parseDate, toMin } from "../plan";
import { useMinuteClock } from "../clock";
import { preloadPage } from "../pages";

/** Whole days from a to b (both YYYY-MM-DD), ignoring the clock. */
function daysBetween(a: string, b: string): number {
  const da = parseDate(a), db = parseDate(b);
  return da && db ? Math.round((db.getTime() - da.getTime()) / 86_400_000) : NaN;
}

function readPlan(json: string | undefined): PlanDoc | null {
  if (!json) return null;
  try {
    const doc = JSON.parse(json);
    return doc && Array.isArray(doc.days) ? doc : null;
  } catch {
    return null;
  }
}

/**
 * What Overview leads with while a trip is under way. Mid-trip, the question is never "how many
 * days until the flight" (it left a week ago) but "where am I today, what's next, when is my
 * alarm, what have I spent" — the four things this answers, with one tap into the day itself.
 * Before and after the trip it renders nothing and the boarding passes keep the top spot.
 */
export default function TodayCard({ detail, onOpenPlan }: { detail: TripDetail; onOpenPlan: () => void }) {
  const { trip, legs, expenses, plan } = detail;
  const clock = useMinuteClock();

  const doc = useMemo(() => readPlan(plan?.plan_json), [plan?.plan_json]);
  const today = isoDate(clock);
  if (!trip.start_date || !trip.end_date || today < trip.start_date || today > trip.end_date) return null;

  const dayNum = daysBetween(trip.start_date, today) + 1;
  const total = daysBetween(trip.start_date, trip.end_date) + 1;
  const city = doc?.days.find((d) => d.date === today)?.city || legForDate(today, legs)?.city || "";
  const day = doc?.days.find((d) => d.date === today);
  const nowMin = clock.getHours() * 60 + clock.getMinutes();
  const upNext = nowOrNext(day, nowMin);

  // In the evening the useful alarm is tomorrow's.
  const tomorrow = isoDate(new Date(clock.getFullYear(), clock.getMonth(), clock.getDate() + 1));
  const nextDay = doc?.days.find((d) => d.date === tomorrow);
  const evening = nowMin >= 17 * 60;
  const alarmDay = evening ? nextDay : day;
  const alarmAt = alarmDay?.alarm_time || alarmDay?.wake_time;
  const showAlarm = !!alarmAt && (evening || (toMin(alarmAt) ?? 0) > nowMin);
  // Red only for an early start (before 07:30) — an alarm by itself isn't a warning.
  const earlyAlarm = (toMin(alarmAt) ?? 24 * 60) < 7 * 60 + 30;

  // Grouped by currency rather than converted: honest without a rate, and it's what the
  // receipts in your pocket say.
  const spent = new Map<string, number>();
  for (const e of expenses) {
    if (e.date === today) spent.set(e.currency, (spent.get(e.currency) || 0) + e.amount);
  }

  return (
    <section className="today-card" aria-label="Today">
      <header className="today-head">
        <span className="today-kicker"><CalendarDays size={13} /> Day {dayNum} of {total}</span>
        <h2 className="today-city" dir="auto">{city || "Today"}</h2>
      </header>

      {upNext ? (
        <div className={`today-next ${upNext.state}`}>
          <span className="today-pill">{upNext.state === "now" ? "Now" : "Next"}</span>
          <span className="today-time">
            {upNext.it.time}
            {upNext.state === "now" && upNext.it.duration_min ? `–${addMin(upNext.it.time, upNext.it.duration_min)}` : ""}
          </span>
          <span className="today-title" dir="auto">{upNext.it.title}</span>
          {upNext.it.details && <p className="today-details" dir="auto">{upNext.it.details}</p>}
        </div>
      ) : (
        <p className="today-empty">
          {day ? "Nothing else scheduled today." : "No plan for today yet."}
        </p>
      )}

      <div className="today-facts">
        {showAlarm && (
          <div className={`today-fact${earlyAlarm ? " warn" : ""}`}>
            <AlarmClock size={14} />
            <span>
              <strong>{evening ? "Tomorrow" : "Alarm"} {alarmAt}</strong>
              {alarmDay?.alarm_reason && <span className="today-sub" dir="auto">{alarmDay.alarm_reason}</span>}
            </span>
          </div>
        )}
        <div className="today-fact">
          <Wallet size={14} />
          <span>
            <strong>
              {spent.size ? [...spent].map(([cur, amt]) => fmtMoney(amt, cur)).join(" · ") : "Nothing yet"}
            </strong>
            <span className="today-sub">spent today</span>
          </span>
        </div>
      </div>

      <button className="cta btn-icon today-open" onPointerDown={() => preloadPage("Plan")} onClick={onOpenPlan}>
        Open today's plan <ArrowRight size={15} />
      </button>
    </section>
  );
}
