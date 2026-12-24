import { useEffect, useState } from "react";
import {
  AlarmClock, BedDouble, Compass, Map as MapIcon, MapPin, Moon, Pencil, Plus, Sparkles, Sun, TrainFront,
  TriangleAlert, UtensilsCrossed,
} from "lucide-react";
import BoardingPass from "./BoardingPass";
import ChangedElsewhere from "./ChangedElsewhere";
import DateRangePicker, { DatePicker } from "./DateRangePicker";
import DonutChart from "./DonutChart";
import { PageNotice } from "./ErrorBoundary";
import Modal from "./Modal";
import { OfflineNotice, AddedBeforeNotice } from "./OfflineBanner";
import PageLoading from "./PageLoading";
import RankedBars from "./RankedBars";
import TimeField from "./TimeField";
import TodayCard from "./TodayCard";
import { isoDate } from "../plan";
import type { Leg, PlanDoc, Trip, TripDetail } from "../types";

/**
 * Every component in every state, on one page, in whichever theme is on — open /?kitchen.
 *
 * It's the design system you can see: the rules live in .claude/skills/design-system, the
 * values in the token block at the top of styles.css, and this page is where a change to either
 * shows up everywhere at once. Check it in both themes (and at phone width) after touching a
 * token or a shared class, and screenshot it for a before/after. Static samples only — it
 * reads nothing from the server and needs no login.
 */

const TOKENS: { group: string; items: [string, string][] }[] = [
  { group: "Paper", items: [["--bg", "page"], ["--card", "card"], ["--card-tint", "inset"], ["--border-strong", "rule"]] },
  { group: "Ink", items: [["--text", "text"], ["--muted", "secondary"], ["--selected", "selected"], ["--selected-tint", "quiet selection"]] },
  { group: "Amber — now / do this next", items: [["--accent", "highlighter"], ["--accent-tint", "wash"], ["--accent-ink", "amber as text"]] },
  { group: "Stamp red — warnings", items: [["--warn", "warning"], ["--warn-tint", "wash"]] },
  { group: "Charts and map pins only", items: [
    ["--series-1", "1"], ["--series-2", "2"], ["--series-3", "3"], ["--series-4", "4"],
    ["--series-5", "5"], ["--series-6", "6"], ["--series-other", "other"],
  ] },
];

function useTheme(): ["light" | "dark", (t: "light" | "dark") => void] {
  const [theme, setThemeState] = useState<"light" | "dark">(
    () => (document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light"),
  );
  const setTheme = (t: "light" | "dark") => {
    document.documentElement.setAttribute("data-theme", t);
    try { localStorage.setItem("theme", t); } catch { /* private mode */ }
    setThemeState(t);
  };
  return [theme, setTheme];
}

function Swatch({ name, role, theme }: { name: string; role: string; theme: string }) {
  const [value, setValue] = useState("");
  useEffect(() => {
    setValue(getComputedStyle(document.documentElement).getPropertyValue(name).trim());
  }, [name, theme]);
  return (
    <li className="ks-swatch">
      <span className="ks-chip" style={{ background: `var(${name})` }} />
      <span><code>{name}</code><br /><span className="hint">{role} · {value}</span></span>
    </li>
  );
}

/** A trip that is always under way, so the Today card and boarding pass have something to show. */
function sampleDetail(): TripDetail {
  const day = (offset: number) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return isoDate(d);
  };
  const today = day(0);
  const plan: PlanDoc = {
    days: [{
      id: "d1", date: today, city: "Kyoto", wake_time: "06:00", alarm_time: "05:30",
      alarm_reason: "Fushimi Inari is empty only before 7", summary: "", warnings: [],
      items: [
        { time: "06:00", kind: "transit", title: "Keihan line to Fushimi-Inari", duration_min: 25 },
        { time: "06:30", kind: "visit", title: "Fushimi Inari", duration_min: 120 },
        { time: "12:00", kind: "meal", title: "Lunch in Gion", duration_min: 60 },
        { time: "21:00", kind: "rest", title: "Back at the hotel", duration_min: 60 },
      ],
    }],
  } as unknown as PlanDoc;
  const legs = [
    { id: 1, city: "Kyoto", country: "Japan", airport: "KIX", arrive_date: day(-3), depart_date: day(4) },
    { id: 2, city: "Seoul", country: "South Korea", airport: "ICN", arrive_date: day(4), depart_date: day(9) },
  ] as unknown as Leg[];
  return {
    trip: {
      id: 0, name: "Sample trip", start_date: day(-3), end_date: day(9), home_city: "Tel Aviv",
      home_airport: "TLV", currency: "JPY", trip_type: "round",
    } as unknown as Trip,
    legs, places: [], bookings: [], todos: [],
    expenses: [{ id: 1, date: today, amount: 1800, currency: "JPY", title: "Matcha", category: "food" }],
    plan: { plan_json: JSON.stringify(plan) },
  } as unknown as TripDetail;
}

export default function KitchenSink() {
  const [theme, setTheme] = useTheme();
  const [detail] = useState(sampleDetail);
  const [now] = useState(() => new Date());
  const [dialog, setDialog] = useState(false);
  const [date, setDate] = useState<string | null>(null);
  const minutesAgo = (m: number) => now.getTime() - m * 60_000;
  const money = (v: number) => `¥${Math.round(v).toLocaleString()}`;

  return (
    <div className="ks-scroll"><div className="pad ks">
      <header className="row spread ks-head">
        <h1><Compass size={18} className="brand-mark" aria-hidden="true" /> Kitchen sink</h1>
        <div className="row">
          <button className={`chip-toggle${theme === "light" ? " active" : ""}`} onClick={() => setTheme("light")}><Sun size={13} /> Light</button>
          <button className={`chip-toggle${theme === "dark" ? " active" : ""}`} onClick={() => setTheme("dark")}><Moon size={13} /> Dark</button>
        </div>
      </header>
      <p className="hint">
        Every shared component in every state. Rules: <code>.claude/skills/design-system/SKILL.md</code> ·
        values: the token block in <code>styles.css</code>.
      </p>

      <h2>Colour, by job</h2>
      {TOKENS.map((g) => (
        <section key={g.group}>
          <h3>{g.group}</h3>
          <ul className="ks-swatches">
            {g.items.map(([name, role]) => <Swatch key={name} name={name} role={role} theme={theme} />)}
          </ul>
        </section>
      ))}

      <h2>Buttons</h2>
      <div className="ks-row">
        <button>Default</button>
        <button className="primary">Primary (ink)</button>
        <button className="cta">Do this next (amber, once per screen)</button>
        <button className="danger">Delete</button>
        <button disabled>Disabled</button>
        <button className="small">Small</button>
      </div>
      <div className="ks-row">
        <button className="chip-toggle"><Pencil size={13} /> Edit</button>
        <button className="chip-toggle active"><MapIcon size={13} /> Map (on)</button>
        <button className="chip-toggle unavailable"><Sparkles size={13} className="ai-mark" /> Needs a key</button>
        <button className="icon-btn" aria-label="Add"><Plus size={15} /></button>
        <button className="icon-btn active" aria-label="Selected"><MapPin size={15} /></button>
      </div>

      <h2>Selection</h2>
      <div className="ks-row">
        <button className="tab">Overview</button>
        <button className="tab active">Plan</button>
        <button className="tab">Expenses</button>
      </div>
      <div className="ks-row">
        <button className="day-chip">
          <span className="day-chip-top"><span className="day-chip-dow">Tue</span><span className="day-chip-count">4 stops</span></span>
          <span className="day-chip-date">Dec 8</span><span className="day-chip-city">Kyoto</span>
        </button>
        <button className="day-chip active">
          <span className="day-chip-top"><span className="day-chip-dow">Wed</span><span className="day-chip-count">5 stops</span></span>
          <span className="day-chip-date">Dec 9</span><span className="day-chip-city">Kyoto</span>
        </button>
        <button className="day-chip">
          <span className="day-chip-top"><span className="day-chip-dow">Thu</span><span className="day-chip-count unsaved"><TriangleAlert size={10} /> Not saved</span></span>
          <span className="day-chip-date">Dec 10</span><span className="day-chip-city">Kyoto</span>
        </button>
        <span className="chip">chip</span>
      </div>
      <div className="ks-row">
        <span className="day-load load-light">Light</span>
        <span className="day-load load-comfortable">Comfortable</span>
        <span className="day-load load-full">Full</span>
        <span className="day-load load-too-much">Too much</span>
      </div>

      <h2>Messages</h2>
      <div className="ks-stack">
        <div className="banner error icon-line"><TriangleAlert size={14} /> Couldn't save: the server didn't answer.</div>
        <div className="banner warn icon-line"><TriangleAlert size={14} /> No LLM key set — plan generation is off.</div>
        <div className="banner busy">Generating your plan…</div>
        <div className="alert type-early_wake icon-line"><AlarmClock size={13} /> Early start: wake 05:30.</div>
        <div className="alert type-overload icon-line"><TriangleAlert size={13} /> Too much for one day: 11 hours of activities.</div>
      </div>

      <h2>A day two people changed</h2>
      <p className="hint">
        Shown over the day strip when both changed the same part of a day: its stops, its summary or
        its wake time. The date is a link when another day is open, and the day's chip says "Not
        saved". Last, the notice on every other page while a change to the plan isn't saved.
      </p>
      <div className="ks-stack">
        <ChangedElsewhere date="2026-12-09" onChoose={() => {}} other={{ items: [
          { time: "06:30", kind: "visit", title: "Fushimi Inari", place_id: null, duration_min: 120 },
          { time: "12:00", kind: "meal", title: "Lunch in Gion", place_id: null, duration_min: 60 },
        ] }} />
        <ChangedElsewhere date="2026-12-10" onOpen={() => {}} onChoose={() => {}} other={{ summary: "Gion at dusk, then dinner by the river", items: [] }} />
        <div className="banner warn icon-line">
          <TriangleAlert size={14} /> <span className="grow">Your last change to the plan isn't saved yet.</span>
          <button className="inline nowrap">Open Plan</button>
        </div>
      </div>

      <h2>Loading and unavailable pages</h2>
      <p className="hint">
        A page downloading its code (in the app it stays hidden for its first 250 ms), and the
        notices for one that couldn't be fetched: offline, then online after an update.
      </p>
      <PageLoading page="Plan" />
      <div className="ks-stack">
        <PageNotice offline onBack={() => {}} />
        <PageNotice offline={false} onBack={() => {}} />
      </div>

      <h2>Offline: the copy kept for the road</h2>
      <p className="hint">
        Overview and Plan from the copy saved the last time there was signal, read-only. The notice
        in its usual state; for 5 s after a tap on something that needs a connection; after a change
        that went out with no answer back, until the connection returns. Then with signal but
        something else answering for TripPlanner: the server down, also after a change it may not
        have got; a sign-in or block page in the way; cookies the server refuses. Then back online
        while the trip is read again. Last, for 8 s, that something added again was there since the first try.
        Controls that can't be used stay in place, marked unavailable, and a tap says why in the
        notice. A locked form keeps its values in full ink.
      </p>
      <div className="ks-stack">
        <OfflineNotice offline savedAt={minutesAgo(12)} now={now} onRetry={async () => {}} />
        <OfflineNotice offline savedAt={minutesAgo(180)} now={now} nudged onRetry={async () => {}} />
        <OfflineNotice offline savedAt={minutesAgo(12)} now={now} unsure onRetry={async () => {}} />
        <OfflineNotice offline why="down" savedAt={minutesAgo(12)} now={now} onRetry={async () => {}} />
        <OfflineNotice offline why="down" savedAt={null} now={now} unsure onRetry={async () => {}} />
        <OfflineNotice offline why="gate" savedAt={minutesAgo(180)} now={now} onRetry={async () => {}} />
        <OfflineNotice offline why="cookies" savedAt={minutesAgo(180)} now={now} onRetry={async () => {}} />
        <OfflineNotice offline={false} savedAt={minutesAgo(180)} now={now} />
        <AddedBeforeNotice />
      </div>
      <div className="ks-row">
        <button className="primary btn-icon unavailable" aria-disabled="true"><Plus size={15} /> New trip</button>
        <button className="chip-toggle unavailable" aria-disabled="true"><Pencil size={13} /> Edit</button>
        <button className="small unavailable" aria-disabled="true">Re-analyze</button>
      </div>
      <div className="alert small">
        2 days of this trip aren't in the plan.
        <button className="inline unavailable" aria-disabled="true">Add them</button>
      </div>
      <fieldset className="ro-lock" disabled>
        <div className="form-grid">
          <label>Name<input defaultValue="Japan + Korea" /></label>
          <label>Home airport<input placeholder="e.g. TLV" /></label>
          <label className="drp-label">Dates
            <DateRangePicker start="2026-12-01" end="2026-12-22" onChange={() => {}} />
          </label>
          <label className="drp-label">No dates yet
            <DateRangePicker start={null} end={null} onChange={() => {}} />
          </label>
          <label>Lands at<TimeField value="17:40" label="Lands at" onSave={() => {}} /></label>
          <label>Leaves at<TimeField value={null} label="Leaves at" onSave={() => {}} /></label>
        </div>
        <button className="primary">Save trip (hidden while locked)</button>
      </fieldset>

      <h2>Inputs</h2>
      <div className="form-grid">
        <label>Text<input placeholder="e.g. Dinner in Gion" /></label>
        <label>Select<select defaultValue="food"><option value="food">food</option><option value="transport">transport</option></select></label>
        <label>Amount<input type="number" defaultValue={1800} /></label>
      </div>

      <h2>Dialog</h2>
      <p className="hint">Escape closes what's on top: the calendar first, then the dialog.</p>
      <div className="ks-row"><button onClick={() => setDialog(true)}>Open a dialog</button></div>
      {dialog && (
        <Modal label="A sample dialog" onClose={() => setDialog(false)}>
          <h3>A sample dialog</h3>
          <label className="block">Date<DatePicker value={date} onChange={setDate} /></label>
          <div className="modal-actions"><button className="primary" onClick={() => setDialog(false)}>Done</button></div>
        </Modal>
      )}

      <h2>A day of the plan</h2>
      <div className="day-card ks-day">
        <div className="day-head"><strong>Wed, Dec 9</strong> · Kyoto</div>
        <div className="alarm-reason icon-line"><AlarmClock size={12} /> Fushimi Inari is empty only before 7</div>
        <ul className="items plan-items">
          <li className="plan-row"><div className="item kind-transit"><span className="time">06:00</span><span className="icon"><TrainFront size={13} /></span><span className="grow">Keihan line to Fushimi-Inari</span><span className="hint">25m</span></div></li>
          <li className="plan-row"><div className="item kind-visit live now"><span className="time">06:30</span><span className="icon"><MapPin size={13} /></span><span className="grow"><span className="live-pill">Now</span>Fushimi Inari<div className="item-details">Go past Yotsutsuji — the crowd thins out after the halfway point.</div><div className="item-tip icon-line"><Sparkles size={11} className="ai-mark" /> The gates glow just after sunrise.</div></span><span className="hint">120m</span></div></li>
          <li className="plan-row"><div className="item kind-meal live next"><span className="time">12:00</span><span className="icon"><UtensilsCrossed size={13} /></span><span className="grow"><span className="live-pill">Next</span>Lunch in Gion</span><span className="hint">60m</span></div></li>
          <li className="plan-row"><div className="item kind-rest"><span className="time">21:00</span><span className="icon"><BedDouble size={13} /></span><span className="grow">Back at the hotel</span><span className="hint">60m</span></div></li>
        </ul>
      </div>

      <h2>Today and the boarding pass</h2>
      <TodayCard detail={detail} onOpenPlan={() => {}} />
      <BoardingPass trip={detail.trip} legs={detail.legs} places={[]} />

      <h2>Charts</h2>
      <div className="exp-breakdowns">
        <div className="exp-breakdown">
          <h3>By category</h3>
          <DonutChart
            centerValue={money(98000)} centerLabel="total" format={money}
            slices={[
              { label: "flights", value: 30000, color: "var(--series-1)" },
              { label: "food", value: 14000, color: "var(--series-2)" },
              { label: "transport", value: 9000, color: "var(--series-3)" },
              { label: "lodging", value: 36000, color: "var(--series-4)" },
              { label: "activities", value: 4000, color: "var(--series-5)" },
              { label: "shopping", value: 4000, color: "var(--series-6)" },
              { label: "other", value: 1000, color: "var(--series-other)" },
            ]}
          />
        </div>
        <div className="exp-breakdown">
          <h3>By city</h3>
          <RankedBars label="Sample spending by city" format={money} bars={[
            { label: "Tokyo", value: 41000 }, { label: "Kyoto", value: 30000 },
            { label: "Seoul", value: 19000 }, { label: "Trip-wide", value: 8000 },
          ]} />
        </div>
      </div>
    </div></div>
  );
}
