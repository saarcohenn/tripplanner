import { useEffect, useRef, useState } from "react";
import {
  ChevronDown, ChevronRight, CreditCard, Globe, Hotel, Plane, Plus, ShoppingBag, Ticket,
  TrainFront, TriangleAlert, UtensilsCrossed, X,
} from "lucide-react";
import { api } from "../api";
import type { Expense, TripDetail } from "../types";
import CategoryBar, { type Segment } from "./CategoryBar";
import FilterIcon from "./FilterIcon";
import CurrencySelect from "./CurrencySelect";
import { DatePicker } from "./DateRangePicker";
import DonutChart, { type Slice } from "./DonutChart";
import RankedBars from "./RankedBars";
import SavedInput from "./SavedInput";
import { fmtMoney } from "../currencies";
import { emptied, saveField } from "../forms";
import { approxNote, convert, convertTo, fxDate, HomeTotal, notCounted, ratesUsed, rowHint, uncountedNote, useRateBook } from "../fx";
import { fmtDayLabel, tripDates } from "../plan";

const CATS = ["flights", "food", "transport", "lodging", "activities", "shopping", "other"] as const;
const CAT_ICON: Record<string, typeof Plane> = {
  flights: Plane, food: UtensilsCrossed, transport: TrainFront, lodging: Hotel,
  activities: Ticket, shopping: ShoppingBag, other: CreditCard,
};

/** Booked items count toward the same categories as manual expenses. */
const BOOKING_KIND_CAT: Record<string, string> = {
  flight: "flights", stay: "lodging", train: "transport", bus: "transport",
  ferry: "transport", car: "transport", activity: "activities", other: "other",
};

/** The six chart hues, defined and validated as a set in styles.css, plus a neutral for "other". */
const SERIES = Array.from({ length: 6 }, (_, i) => `var(--series-${i + 1})`);
const OTHER_COLOR = "var(--series-other)";
const ROLLUP = "other";

/**
 * Six named categories against six hues, so each one owns its hue outright rather than taking
 * whichever is free, and "other" is always the neutral. That's what lets a day's bar and the
 * summary ring use the same colour for food, and keeps food's colour from moving on a day it
 * didn't come up.
 */
const CAT_COLOR: Record<string, string> = Object.fromEntries(
  CATS.map((c, i) => [c, c === ROLLUP ? OTHER_COLOR : SERIES[i]]),
);
const CAT_RANK = new Map<string, number>(CATS.map((c, i) => [c as string, i]));

type Order = "newest" | "oldest";
type View = { order: Order; collapsed: string[] };

/**
 * How this device likes to look at this trip's expenses: which way the days run and which of
 * them are folded away. It lives in the browser rather than the trip because it is about the
 * screen in your hand — the phone you log lunch on wants today at the top and the other three
 * weeks out of the way, and it should still look like that when you come back to the tab.
 */
const VIEW_KEY = (tripId: number) => `tripplanner.expenses.view.${tripId}`;

function loadView(tripId: number): Partial<View> {
  try {
    return JSON.parse(localStorage.getItem(VIEW_KEY(tripId)) || "{}") as Partial<View>;
  } catch {
    return {}; // private mode, or something else's key — the defaults are fine
  }
}

function saveView(tripId: number, view: View) {
  try {
    localStorage.setItem(VIEW_KEY(tripId), JSON.stringify(view));
  } catch { /* storage full or blocked: the view just doesn't outlive the tab */ }
}

/**
 * Slices for one ring.
 *
 * Two things are load-bearing beyond "turn numbers into arcs":
 *
 * - A dozen one-percent slivers read as static rather than data, so anything below
 *   `minPct`, and anything past the slot count, folds into a single "other".
 * - Slices come out in `order` — the fixed identity order of the thing being counted,
 *   not descending value — and take slots in that sequence. The palette's guarantee is
 *   that *consecutive* slots stay apart under colourblind simulation, so neighbouring
 *   arcs have to be consecutive slots. Sorting by value would put arbitrary pairs
 *   against each other, which is a test no eight-colour palette passes.
 *
 * `colors` pins a label to a slot for a set small enough to own one each (the categories);
 * without it slots are handed out in `order`.
 */
function toSlices(
  totals: Record<string, number>, order: string[],
  colors?: Record<string, string>, minPct = 2,
): Slice[] {
  const present = Object.entries(totals).filter(([, v]) => v > 0);
  const total = present.reduce((s, [, v]) => s + v, 0);
  if (total <= 0) return [];

  // Which entities earn a slice: biggest first, so the rollup drops the smallest.
  const keep = new Set(
    present
      .sort((a, b) => b[1] - a[1])
      .filter(([, v], i) => i < SERIES.length && (v / total) * 100 >= minPct)
      .map(([label]) => label)
  );

  const rank = new Map(order.map((label, i) => [label, i]));
  const slices = [...keep]
    .sort((a, b) => (rank.get(a) ?? 99) - (rank.get(b) ?? 99))
    .map((label, i) => ({ label, value: totals[label], color: colors?.[label] || SERIES[i] }));

  const rest = total - slices.reduce((s, x) => s + x.value, 0);
  if (rest > 0.005) {
    // Merge rather than push, so a real "other" category and the rollup don't collide.
    const existing = slices.find((s) => s.label === ROLLUP);
    if (existing) existing.value += rest;
    else slices.push({ label: ROLLUP, value: rest, color: colors?.[ROLLUP] || OTHER_COLOR });
  }
  return slices;
}

export default function ExpensesTab({ detail, refresh, homeCurrency }: {
  detail: TripDetail;
  refresh: () => Promise<void>;
  homeCurrency: string | null;
}) {
  const { trip, legs, expenses, bookings } = detail;
  const [form, setForm] = useState({
    title: "", amount: "", category: "food", leg_id: "" as number | "",
    date: "", notes: "", currency: trip.currency || "USD",
  });
  const [expanded, setExpanded] = useState<number | null>(null);

  // Newest day first by default: on a trip the day you are adding to is today's.
  const [order, setOrder] = useState<Order>(() => loadView(trip.id).order || "newest");
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(loadView(trip.id).collapsed || []));
  const [filtersOpen, setFiltersOpen] = useState(false);
  // Filters are deliberately not remembered — a filter you forgot you set reads as missing data.
  const [catFilter, setCatFilter] = useState<Set<string>>(new Set());
  const [cityFilter, setCityFilter] = useState<Set<number | null>>(new Set());

  useEffect(() => { saveView(trip.id, { order, collapsed: [...collapsed] }); }, [trip.id, order, collapsed]);

  const home = homeCurrency || trip.currency || "USD";
  const book = useRateBook(home, detail);
  // Before the first answer there is nothing honest to show: no rates yet is not "spent nothing",
  // and a sum of only the home-currency rows would be a wrong number, so every total waits.
  const ready = book.ready;

  const amount = useRef<HTMLInputElement>(null);
  async function add() {
    if (amount.current?.validity.badInput) return void amount.current.reportValidity(); // "100-150"
    if (!form.title || form.amount === "") return;
    await api.add(`/trips/${trip.id}/expenses`, {
      ...form,
      amount: Number(form.amount),
      leg_id: legs.some((l) => l.id === form.leg_id) ? form.leg_id : null, // a city deleted since shows as "Trip-wide"
      date: form.date || null,
    });
    setForm((f) => emptied(f, form, ["title", "amount", "notes"]));
    await refresh();
  }

  async function patch(e: Expense, patchObj: Partial<Expense>, was?: Record<string, string>) {
    await saveField(`/expenses/${e.id}`, patchObj, was);
    await refresh();
  }

  async function remove(e: Expense) {
    await api.del(`/expenses/${e.id}`);
    await refresh();
  }

  const legName = new Map(legs.map((l) => [l.id, l.city]));

  // Each row converted once, at the rate of its own day (fx.ts), and every total below reads these.
  const expHome = new Map(expenses.map((e) => [e.id, convert(book, e.amount, e.currency, fxDate(e))]));
  const priced = bookings.filter((b) => b.cost != null);
  const bookHome = new Map(priced.map((b) => [b.id, convert(book, b.cost as number, b.currency, fxDate(b))]));

  const all = new HomeTotal();
  const byCategory: Record<string, number> = {};
  const byCity: Record<string, number> = {};
  function count(cat: string, legId: number | null, value: number) {
    byCategory[cat] = (byCategory[cat] || 0) + value;
    const city = (legId != null && legName.get(legId)) || "Trip-wide";
    byCity[city] = (byCity[city] || 0) + value;
  }
  for (const e of expenses) count(e.category, e.leg_id, all.add(expHome.get(e.id)!, e.amount, e.currency));
  for (const b of priced) {
    count(BOOKING_KIND_CAT[b.kind] || "other", b.leg_id, all.add(bookHome.get(b.id)!, b.cost as number, b.currency));
  }
  const grandTotal = all.value;
  // What's been spent of the budget, in the budget's own currency and each amount at its own day's
  // rate. So a yen budget is used up when the yen are, whatever the yen does afterwards, and everyone
  // on the trip sees the same share of it, whatever their home currency.
  const budget = trip.budget || 0;
  const budgetCur = trip.currency || home;
  let used = 0, someUnknown = false;
  function use(amount: number, currency: string, date: string | null) {
    const v = convertTo(book, budgetCur, amount, currency, date);
    if (v == null) someUnknown = true; else used += v;
  }
  for (const e of expenses) use(e.amount, e.currency, fxDate(e));
  for (const b of priced) use(b.cost as number, b.currency, fxDate(b));
  const over = book.ready ? Math.round(used - budget) : 0; // in whole units, as shown: never "₪0 over!"
  const rates = ratesUsed(all, book);
  const approx = approxNote(all, book);
  const uncounted = uncountedNote(all, book);
  // The ring's identity order is the canonical category order, stable as amounts change,
  // which is what keeps a slice's colour from jumping around between visits. Cities are a
  // second category, so they get ranked neutral bars rather than borrowing the same hues.
  const catSlices = toSlices(byCategory, [...CATS], CAT_COLOR);
  const cityBars = Object.entries(byCity).map(([label, value]) => ({ label, value }));

  /**
   * The list, aggregated into one card per day.
   *
   * A day here is a date, not a day of the plan: an expense carries a date and nothing
   * else, and the eSIM you bought three weeks before you flew is still a trip expense.
   * Dates inside the trip window get the number of the day they land on, the ones outside
   * it say which side they're on, and the undated ones collect at the end — where the
   * missing date is the obvious thing to fix rather than a row you have to hunt for.
   */
  const dates = tripDates(trip, legs);
  const dayNo = new Map(dates.map((d, i) => [d, i + 1]));
  const firstDay = dates[0];
  const lastDay = dates[dates.length - 1];

  function dayBadge(date: string): string {
    const n = dayNo.get(date);
    if (n) return `Day ${n}`;
    // A trip with no dates set has no days to count, so the badge stays off entirely
    // rather than labelling every row "before".
    if (!firstDay) return "";
    return date < firstDay ? "Before" : lastDay && date > lastDay ? "After" : "";
  }

  const anyFilterActive = catFilter.size > 0 || cityFilter.size > 0;
  function matchesFilters(e: Expense) {
    if (catFilter.size > 0 && !catFilter.has(CAT_RANK.has(e.category) ? e.category : ROLLUP)) return false;
    if (cityFilter.size > 0 && !cityFilter.has(e.leg_id)) return false;
    return true;
  }
  const shown = anyFilterActive ? expenses.filter(matchesFilters) : expenses;
  /**
   * "⚠ ¥14,500 not counted" beside a total that had to leave amounts out, because they have no
   * rate right now. Without it a day of yen reads as ₪0, as if nothing was spent. Null otherwise.
   */
  const leftOut = (t: HomeTotal) => ready && t.uncounted.size > 0
    ? <span className="hint"><TriangleAlert size={12} /> {notCounted(t)} not counted</span>
    : null;

  const shownSum = new HomeTotal();
  for (const e of shown) shownSum.add(expHome.get(e.id)!, e.amount, e.currency);
  // When nothing converted, the "not counted" part is the whole story: no "₪0" in front of it.
  const shownMoney = !ready ? "…"
    : shownSum.counted || !shownSum.uncounted.size ? fmtMoney(shownSum.value, home) : null;
  const shownLeftOut = leftOut(shownSum);

  type DayGroup = { key: string; date: string | null; items: Expense[]; sum: HomeTotal; byCat: Record<string, number> };
  const undated: DayGroup = { key: "undated", date: null, items: [], sum: new HomeTotal(), byCat: {} };
  const byDay = new Map<string, DayGroup>();
  // The cards describe what's in them: with a filter on, a day's total and its bar are the
  // total and the mix of the rows you can actually see, and a day with nothing left drops out.
  for (const e of shown) {
    let group = e.date ? byDay.get(e.date) : undated;
    if (!group) {
      group = { key: e.date as string, date: e.date, items: [], sum: new HomeTotal(), byCat: {} };
      byDay.set(e.date as string, group);
    }
    group.items.push(e);
    const value = group.sum.add(expHome.get(e.id)!, e.amount, e.currency);
    // A category the app no longer offers (an old row, an import) still has to land
    // somewhere with a colour — "other" is where the donut puts it too.
    const cat = CAT_RANK.has(e.category) ? e.category : ROLLUP;
    group.byCat[cat] = (group.byCat[cat] || 0) + value;
  }
  const dated = [...byDay.values()].sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  if (order === "newest") dated.reverse();
  // The undated stay at the end whichever way the dated ones run: they aren't late or early,
  // they're unfinished, and the end is where you go to finish them.
  const days = undated.items.length ? [...dated, undated] : dated;

  const allCollapsed = days.length > 0 && days.every((g) => collapsed.has(g.key));
  function toggleDay(key: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }
  function toggleAll() {
    // Only the days on screen move — a filtered-out day keeps whatever state it had.
    const keys = days.map((g) => g.key);
    setCollapsed((prev) =>
      allCollapsed
        ? new Set([...prev].filter((k) => !keys.includes(k)))
        : new Set([...prev, ...keys])
    );
  }
  function toggleIn<T>(set: Set<T>, value: T): Set<T> {
    const next = new Set(set);
    if (next.has(value)) next.delete(value); else next.add(value);
    return next;
  }
  function clearFilters() {
    setCatFilter(new Set());
    setCityFilter(new Set());
  }

  /** One segment per category the day actually had, in the categories' own fixed order. */
  function segmentsFor(g: DayGroup): Segment[] {
    return Object.entries(g.byCat)
      .filter(([, v]) => v > 0)
      .sort((a, b) => (CAT_RANK.get(a[0]) ?? 99) - (CAT_RANK.get(b[0]) ?? 99))
      .map(([label, value]) => ({ label, value, color: CAT_COLOR[label] }));
  }

  /** One expense: a line in its day's table when closed, the edit form when open. */
  function expenseCard(e: Expense) {
    const open = expanded === e.id;
    const c = expHome.get(e.id)!;
    return (
      <div className="bcard" key={e.id}>
        <button className="bcard-head" onClick={() => setExpanded(open ? null : e.id)}>
          <span className="bcard-chev">{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
          {(() => { const CatIcon = CAT_ICON[e.category] || CreditCard; return <CatIcon size={14} aria-label={e.category} />; })()}
          <span className="grow bcard-title" dir="auto">{e.title}</span>
          <span className="hint icon-line" dir="auto">{(e.leg_id != null && legName.get(e.leg_id)) || <Globe size={12} />}</span>
          <span className="bcard-cost nowrap">{fmtMoney(e.amount, e.currency)}</span>
        </button>
        {open && (
          <div className="bcard-body">
            <label className="block">What did you pay for?
              <SavedInput dir="auto" value={e.title} onSave={(v, from) => patch(e, { title: v }, { title: from })} />
            </label>
            <label className="block">Amount
              <div className="row amount-row">
                <SavedInput type="number" value={String(e.amount)} onSave={(v, from) => v !== "" && Number(v) !== Number(from) && patch(e, { amount: Number(v) }, { amount: from })} />
                <CurrencySelect value={e.currency} legs={legs} onChange={(code) => patch(e, { currency: code })} />
              </div>
            </label>
            {c.basis.kind !== "same" && <p className="hint">{rowHint(c, e.currency, home)}</p>}
            <div className="two-col">
              <label className="block">Category
                <select value={e.category} onChange={(ev) => patch(e, { category: ev.target.value })}>
                  {CATS.map((cat) => <option key={cat}>{cat}</option>)}
                </select>
              </label>
              <label className="block">City
                <select value={e.leg_id ?? ""} onChange={(ev) => patch(e, { leg_id: ev.target.value === "" ? null : Number(ev.target.value) })}>
                  <option value="">Trip-wide</option>
                  {legs.map((l) => <option key={l.id} value={l.id}>{l.city}</option>)}
                </select>
              </label>
            </div>
            <label className="block">Date
              <DatePicker value={e.date} label="When?" onChange={(v) => patch(e, { date: v })} />
            </label>
            <label className="block">Notes
              <SavedInput dir="auto" placeholder="Optional notes…" value={e.notes} onSave={(v, from) => patch(e, { notes: v }, { notes: from })} />
            </label>
            <div className="row spread">
              <span />
              <button className="danger small" onClick={() => remove(e)}>Delete expense</button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="pad wide">
      <h2>Summary <span className="hint">— in {home}{rates && `, ${rates}`}</span></h2>
      <div className="exp-summary">
        <div className="exp-stat">
          <div className="exp-num" aria-busy={!ready}>{ready ? fmtMoney(grandTotal, home) : "…"}</div>
          <div className="hint">{ready ? "spent total (incl. bookings)" : `converting to ${home}…`}</div>
          {approx && <div className="hint exp-fx-note">{approx}</div>}
          {uncounted && <div className="alert small icon-line exp-fx-note"><TriangleAlert size={12} /> {uncounted}</div>}
        </div>
        {budget > 0 && (
          <div className="exp-stat grow">
            <div className="budget-bar">
              <div
                className={`budget-fill ${over > 0 ? "over" : ""}`}
                style={{ width: `${ready ? Math.min(100, (used / budget) * 100) : 0}%` }}
              />
            </div>
            <div className="hint">
              {ready && someUnknown && "at least "}{ready ? ((used / budget) * 100).toFixed(0) : "…"}% of {fmtMoney(budget, budgetCur)} budget
              {over > 0 && <strong className="over-text"> — {fmtMoney(over, budgetCur)} over!</strong>}
            </div>
          </div>
        )}
      </div>

      <div className="exp-breakdowns">
        <div className="exp-breakdown">
          <h3>By category</h3>
          {ready ? (
            <DonutChart
              slices={catSlices} centerValue={fmtMoney(grandTotal, home)} centerLabel="total"
              format={(v) => fmtMoney(v, home)}
            />
          ) : <p className="hint">Converting to {home}…</p>}
        </div>
        <div className="exp-breakdown">
          <h3>By city</h3>
          {ready
            ? <RankedBars bars={cityBars} label="Spending by city" format={(v) => fmtMoney(v, home)} />
            : <p className="hint">Converting to {home}…</p>}
        </div>
      </div>

      <h2>Expenses</h2>
      <div className="add-row exp-add-row">
        <label className="block">What did you pay for?
          <input dir="auto" placeholder="e.g. Dinner in Gion" value={form.title}
            onChange={(e) => setForm({ ...form, title: e.target.value })} onKeyDown={(e) => e.key === "Enter" && add()} />
        </label>
        <label className="block">Amount
          <div className="row amount-row">
            <input ref={amount} type="number" placeholder="0" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
            <CurrencySelect value={form.currency} legs={legs} onChange={(c) => setForm({ ...form, currency: c })} />
          </div>
        </label>
        {/* Date sits before category/city so the wide-screen grid pairs it with Amount
            rather than stranding it under the full-width pair below. */}
        <label className="block">Date
          <DatePicker value={form.date || null} label="When?" onChange={(v) => setForm({ ...form, date: v || "" })} />
        </label>
        <div className="two-col">
          <label className="block">Category
            <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
              {CATS.map((c) => <option key={c}>{c}</option>)}
            </select>
          </label>
          <label className="block">City
            <select value={form.leg_id} onChange={(e) => setForm({ ...form, leg_id: e.target.value === "" ? "" : Number(e.target.value) })}>
              <option value="">Trip-wide</option>
              {legs.map((l) => <option key={l.id} value={l.id}>{l.city}</option>)}
            </select>
          </label>
        </div>
        <button className="fab-add" onClick={add} aria-label="Add expense" title="Add expense"><Plus size={18} /></button>
      </div>

      {expenses.length > 0 && (
        <div className="exp-toolbar">
          <div className="row spread">
            <span className="hint" dir="auto">
              {anyFilterActive
                ? `Showing ${shown.length} of ${expenses.length}`
                : `${expenses.length} ${expenses.length === 1 ? "expense" : "expenses"}`}
              {shownMoney && ` · ${shownMoney}`}
            </span>
            <div className="row" style={{ gap: 6 }}>
              <button className="small" onClick={toggleAll} disabled={days.length === 0}>
                {allCollapsed ? "Expand all" : "Collapse all"}
              </button>
              <button
                className={`icon-btn${filtersOpen ? " active" : ""}`} title="Filter and sort"
                aria-label="Filter and sort" aria-expanded={filtersOpen}
                onClick={() => setFiltersOpen((v) => !v)}
              >
                <FilterIcon />
                {anyFilterActive && <span className="badge-dot" />}
              </button>
            </div>
          </div>
          {/* A line of its own: beside the count it would squeeze the buttons on a phone. */}
          {shownLeftOut && <div>{shownLeftOut}</div>}

          {filtersOpen && (
            <div className="filter-bar">
              <div className="filter-row">
                <span className="filter-label">Order</span>
                <div className="filter-chips">
                  {(["newest", "oldest"] as Order[]).map((o) => (
                    <button key={o} className={`chip-toggle${order === o ? " active" : ""}`} onClick={() => setOrder(o)}>
                      {o === "newest" ? "Newest first" : "Oldest first"}
                    </button>
                  ))}
                </div>
              </div>
              <div className="filter-row">
                <span className="filter-label">Category</span>
                <div className="filter-chips">
                  {CATS.map((c) => (
                    <button
                      key={c} className={`chip-toggle${catFilter.has(c) ? " active" : ""}`}
                      onClick={() => setCatFilter((prev) => toggleIn(prev, c as string))}
                    >
                      {c}
                    </button>
                  ))}
                </div>
              </div>
              {legs.length > 0 && (
                <div className="filter-row">
                  <span className="filter-label">City</span>
                  <div className="filter-chips">
                    {legs.map((l) => (
                      <button
                        key={l.id} dir="auto" className={`chip-toggle${cityFilter.has(l.id) ? " active" : ""}`}
                        onClick={() => setCityFilter((prev) => toggleIn(prev, l.id as number | null))}
                      >
                        {l.city}
                      </button>
                    ))}
                    <button
                      className={`chip-toggle${cityFilter.has(null) ? " active" : ""}`}
                      onClick={() => setCityFilter((prev) => toggleIn(prev, null as number | null))}
                    >
                      <Globe size={12} /> Trip-wide
                    </button>
                  </div>
                </div>
              )}
              {anyFilterActive && (
                <button className="small btn-icon" onClick={clearFilters}>Clear filters <X size={12} /></button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="day-exp-list">
        {days.map((g) => {
          const badge = g.date ? dayBadge(g.date) : "No date";
          const open = !collapsed.has(g.key);
          return (
            <section className="day-exp" key={g.key}>
              {/* The header is the fold: the day's number, date, total and mix stay on screen,
                  and only its rows go away — that is the view you want while scrolling a trip. */}
              <button
                className="day-exp-head" aria-expanded={open}
                onClick={() => toggleDay(g.key)}
              >
                <span className="day-exp-chev">{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</span>
                {badge && <span className={`day-exp-no${g.date ? "" : " undated"}`}>{badge}</span>}
                <span className="day-exp-date">
                  {g.date ? fmtDayLabel(g.date) : `${g.items.length} ${g.items.length === 1 ? "expense" : "expenses"}`}
                </span>
                {/* Before the total, so on a narrow card the two drop onto the next line together. */}
                {leftOut(g.sum)}
                <span className="day-exp-total">
                  {!ready ? "…" : g.sum.counted || !g.sum.uncounted.size ? fmtMoney(g.sum.value, home) : "—"}
                </span>
              </button>
              {/* Until the rates are in, a bar of just the home-currency rows would show the wrong mix. */}
              <CategoryBar segments={ready ? segmentsFor(g) : []} format={(v) => fmtMoney(v, home)} />
              {open && <div className="day-exp-rows">{g.items.map(expenseCard)}</div>}
            </section>
          );
        })}
      </div>
      {expenses.length > 0 && days.length === 0 && (
        <p className="hint">
          Nothing matches these filters. <button className="inline" onClick={clearFilters}>Clear them</button>
        </p>
      )}
      {expenses.length === 0 && <p className="hint">No expenses recorded yet. Booking costs from the Bookings tab are included in the summary automatically.</p>}
      {expenses.length > 0 && (
        <p className="hint">
          Each day's bar is that day's spending split by category, in the colours of the By category
          legend above — hover a segment for what it was. Click a row to expand and edit it: fix the
          amount or currency to match what your card was actually charged.
        </p>
      )}
      <p className="hint">
        Pay in any currency — pick it next to the amount (local currencies for this trip's countries are suggested first).
        The summary converts everything to your home currency ({home}), set in Profile → Money, at the
        exchange rate of the day it was paid: European Central Bank reference rates, so a weekend or bank
        holiday uses the last business day before it. Today's, upcoming and undated amounts use today's
        rate. A booking uses the rate of the day under "Paid on" in Bookings, or of its check-in or
        departure day if that's empty.
      </p>
    </div>
  );
}
