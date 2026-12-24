import { useState } from "react";
import { ChevronDown, ChevronRight, GripVertical } from "lucide-react";
import { airportCode } from "../airports";
import { api } from "../api";
import { readOnly, useConnection } from "../connection";
import { emptied } from "../forms";
import type { Leg, Trip, TripDetail } from "../types";
import BoardingPass from "./BoardingPass";
import TodayCard from "./TodayCard";
import CurrencySelect from "./CurrencySelect";
import DateRangePicker from "./DateRangePicker";
import SavedInput from "./SavedInput";
import TimeField from "./TimeField";

function fmtDate(d: string | null): string {
  if (!d) return "?";
  const dt = new Date(`${d}T00:00:00`);
  if (isNaN(dt.getTime())) return d;
  return dt.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function fmtRange(a: string | null, b: string | null): string {
  if (!a && !b) return "";
  return `${fmtDate(a)} → ${fmtDate(b)}`;
}

const TYPES = { round: "Round trip", oneway: "One-way", multicity: "Multi-city" };

/** The form's fields, the way they're stored. */
const stored = (t: Trip) => ({
  name: t.name, trip_type: t.trip_type, start_date: t.start_date || null,
  end_date: t.end_date || null, home_city: t.home_city,
  home_airport: (t.home_airport || "").trim().toUpperCase(),
  budget: t.budget === null || t.budget === ("" as any) ? null : Number(t.budget),
  currency: t.currency, notes: t.notes,
});
type Field = keyof ReturnType<typeof stored>;
const LABELS: Record<Field, string> = {
  name: "Name", trip_type: "Type", start_date: "Starts", end_date: "Ends", home_city: "Home city",
  home_airport: "Home airport", budget: "Budget", currency: "Budget currency", notes: "Notes",
};

/** The fields two versions of the trip differ in. A budget is typed as text and stored as a number. */
function changed(a: Trip, b: Trip): Field[] {
  const [x, y] = [stored(a), stored(b)];
  return (Object.keys(x) as Field[]).filter((f) => x[f] !== y[f]);
}
const only = (t: Partial<Trip>, fields: Field[]): Partial<Trip> => Object.fromEntries(fields.map((f) => [f, t[f]]));

function shown(t: Trip, f: Field): string {
  const v = stored(t)[f];
  if (v == null || v === "") return "(empty)";
  return f === "trip_type" ? TYPES[t.trip_type] : f === "start_date" || f === "end_date" ? fmtDate(t[f]) : String(v);
}

export default function OverviewTab({ detail, refresh, onOpenPlan }: {
  detail: TripDetail;
  refresh: () => Promise<void>;
  onOpenPlan: () => void;
}) {
  const { trip, legs, places } = detail;
  // The copy kept for the road is read-only: a fieldset locks every field at once, values in full
  // ink, and hides the buttons that would save (fieldset.ro-lock in styles.css). Expanding a leg
  // still works.
  const ro = readOnly(useConnection());
  const [form, setForm] = useState({ ...trip });
  // The form follows the trip on screen (the copy first, the live trip after it, then whatever
  // somebody else saves), field by field: anything typed here and not saved yet is kept. `from`: what
  // those fields held when the typing began (saveTrip).
  const [seed, setSeed] = useState({ detail, from: trip });
  if (detail !== seed.detail) {
    const now = { ...trip, ...only(form, changed(form, seed.detail.trip)) };
    setForm(now);
    setSeed({ detail, from: { ...trip, ...only(seed.from, changed(now, trip)) } });
  }
  const [newLeg, setNewLeg] = useState({ city: "", country: "", arrive_date: "", depart_date: "" });
  // Locked and empty, the add-a-leg form is three blank boxes: it shows read-only only to keep a
  // draft typed before the signal dropped in sight.
  const showAddLeg = !ro || Object.values(newLeg).some(Boolean);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [dragId, setDragId] = useState<number | null>(null);
  const [overId, setOverId] = useState<number | null>(null);

  async function saveTrip() {
    // Only what was changed here: somebody else may have changed the rest since it was read. And with
    // what was there before, so what they wrote in the same field meanwhile isn't replaced unseen.
    const fields = changed(form, trip);
    const mine = only(stored(form), fields);
    const send = async (was: Trip) => {
      await api.put(`/trips/${trip.id}`, { ...mine, was: only(was, fields) });
      setSeed((s) => ({ ...s, from: { ...s.from, ...mine } }));
    };
    try {
      await send(seed.from);
    } catch (e) {
      const { status, body } = e as { status?: number; body?: { fields?: Field[]; trip?: Trip } };
      if (status !== 409 || !body?.fields || !body.trip) throw e;
      const theirs = body.fields.map((f) => `${LABELS[f]}: ${shown(body.trip!, f)}`).join("\n");
      if (!window.confirm(`Somebody else changed this meanwhile:\n\n${theirs}\n\nReplace it with yours? If not, nothing is saved, and yours stays in the form.`)) return refresh();
      await send(body.trip);
    }
    await refresh();
  }

  async function addLeg() {
    if (!newLeg.city) return;
    await api.add(`/trips/${trip.id}/legs`, {
      ...newLeg,
      arrive_date: newLeg.arrive_date || null,
      depart_date: newLeg.depart_date || null,
    }); // where it goes (last) is the server's to say: sent again after a lost answer, it's the same save
    setNewLeg((l) => emptied(l, newLeg, ["city", "country", "arrive_date", "depart_date"]));
    await refresh();
  }

  async function updateLeg(leg: Leg, patch: Partial<Leg>) {
    await api.put(`/legs/${leg.id}`, patch);
    await refresh();
  }

  async function deleteLeg(leg: Leg) {
    if (!window.confirm(`Remove leg ${leg.city}? Places stay but lose their city link.`)) return;
    await api.del(`/legs/${leg.id}`);
    await refresh();
  }

  // Reorders by renumbering every leg's seq 0..n-1 in the new order — simpler and more robust
  // than swapping pairs, since a drag can move an item past several others in one gesture.
  async function reorder(fromId: number, toId: number) {
    if (fromId === toId) return;
    const ids = legs.map((l) => l.id);
    const from = ids.indexOf(fromId);
    const to = ids.indexOf(toId);
    if (from === -1 || to === -1) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    await Promise.all(
      ids.map((id, i) => {
        const leg = legs.find((l) => l.id === id)!;
        return leg.seq !== i ? api.put(`/legs/${id}`, { seq: i }) : Promise.resolve();
      })
    );
    await refresh();
  }

  // Pointer Events cover mouse + touch + pen in one code path — no native HTML5 drag-and-drop,
  // whose touch support is inconsistent across mobile browsers.
  function startDrag(legId: number) {
    setDragId(legId);
    let currentOverId: number | null = null;

    function onMove(e: PointerEvent) {
      const cardEl = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>(
        "[data-leg-id]"
      );
      currentOverId = cardEl ? Number(cardEl.dataset.legId) : null;
      setOverId(currentOverId);
    }
    function onUp() {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setDragId(null);
      setOverId(null);
      if (currentOverId != null && currentOverId !== legId) void reorder(legId, currentOverId);
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  return (
    <div className="pad wide">
      {/* Renders only while the trip is under way, and then it's the first thing you need. */}
      <TodayCard detail={detail} onOpenPlan={onOpenPlan} />
      {/* Driven by the form (not the saved trip) so it re-counts live as you pick dates. */}
      <BoardingPass trip={form} legs={legs} places={places} />
      {/* Two independent groups — side by side once there's width for it, so a wide screen
          shows the whole trip without scrolling instead of stretching one long column. */}
      <div className="ov-cols">
      <section className="ov-col">
      <h2>Trip details</h2>
      <fieldset className="ro-lock" disabled={ro}>
      <div className="form-grid">
        <label>Name <input dir="auto" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
        <label>Type
          <select value={form.trip_type} onChange={(e) => setForm({ ...form, trip_type: e.target.value as any })}>
            {Object.entries(TYPES).map(([type, name]) => <option key={type} value={type}>{name}</option>)}
          </select>
        </label>
        <label className="drp-label">Dates
          <DateRangePicker
            start={form.start_date} end={form.end_date}
            onChange={(s, e) => setForm({ ...form, start_date: s, end_date: e })}
          />
        </label>
        <label>Home city <input dir="auto" value={form.home_city ?? ""} onChange={(e) => setForm({ ...form, home_city: e.target.value })} /></label>
        <label>Home airport
          <input
            dir="ltr" maxLength={3} className="code-input"
            placeholder={airportCode(form.home_city ?? "", "", null) ?? "e.g. TLV"}
            value={form.home_airport ?? ""}
            onChange={(e) => setForm({ ...form, home_airport: e.target.value.toUpperCase() })}
          />
        </label>
        <label>Budget <input type="number" value={form.budget ?? ""} onChange={(e) => setForm({ ...form, budget: e.target.value as any })} /></label>
        <label>Budget currency <CurrencySelect value={form.currency || "USD"} legs={legs} onChange={(c) => setForm({ ...form, currency: c })} /></label>
      </div>
      <label className="block">Notes
        <textarea dir="auto" rows={3} value={form.notes ?? ""} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
      </label>
      <button className="primary" onClick={saveTrip}>Save trip</button>
      </fieldset>
      </section>

      <section className="ov-col">
      <h2>Legs (cities, in order)</h2>
      {showAddLeg && (
      <div className="add-row leg-add-row">
        <fieldset className="ro-lock" disabled={ro}>
        <div className="two-col">
          <label className="block">City
            <input dir="auto" placeholder="e.g. Seoul" value={newLeg.city} onChange={(e) => setNewLeg({ ...newLeg, city: e.target.value })} />
          </label>
          <label className="block">Country
            <input dir="auto" placeholder="e.g. South Korea" value={newLeg.country} onChange={(e) => setNewLeg({ ...newLeg, country: e.target.value })} />
          </label>
        </div>
        <label className="block">Dates
          <DateRangePicker
            start={newLeg.arrive_date || null} end={newLeg.depart_date || null}
            startLabel="Arrive" endLabel="Depart"
            onChange={(a, d) => setNewLeg({ ...newLeg, arrive_date: a || "", depart_date: d || "" })}
          />
        </label>
        <button className="primary" onClick={addLeg}>+ Add leg</button>
        </fieldset>
      </div>
      )}

      <div className="leg-list">
        {legs.map((l) => {
          const open = expanded === l.id;
          const isDragging = dragId === l.id;
          const isOver = overId === l.id && dragId !== l.id;
          return (
            <div
              key={l.id}
              data-leg-id={l.id}
              className={`leg-card${isDragging ? " dragging" : ""}${isOver ? " drag-over" : ""}`}
            >
              <div className="leg-head">
                <button
                  type="button" className="leg-drag-handle" aria-label="Drag to reorder" disabled={ro}
                  onPointerDown={(e) => { e.preventDefault(); startDrag(l.id); }}
                ><GripVertical size={15} /></button>
                <button className="leg-summary" onClick={() => setExpanded(open ? null : l.id)}>
                  <span className="leg-chev">{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
                  <span className="grow leg-summary-text" dir="auto">
                    <strong>{l.city || "New leg"}</strong>
                    {l.country && <span className="hint"> · {l.country}</span>}
                  </span>
                  <span className="hint nowrap">{fmtRange(l.arrive_date, l.depart_date)}</span>
                </button>
              </div>
              {open && (
                <div className="leg-body">
                  <fieldset className="ro-lock" disabled={ro}>
                  <div className="two-col">
                    <label className="block">City
                      <SavedInput dir="auto" value={l.city} onSave={(v) => updateLeg(l, { city: v })} />
                    </label>
                    <label className="block">Country
                      <SavedInput dir="auto" value={l.country} onSave={(v) => updateLeg(l, { country: v })} />
                    </label>
                  </div>
                  <label className="block">Airport code
                    <SavedInput
                      dir="ltr" maxLength={3} className="code-input"
                      placeholder={airportCode(l.city, l.country, null) ?? "e.g. ICN"}
                      value={l.airport}
                      onSave={(v) => {
                        const code = v.trim().toUpperCase();
                        if (code !== (l.airport ?? "")) return updateLeg(l, { airport: code });
                      }}
                    />
                    <span className="hint">Shown on the boarding pass. Left blank, the app uses the code it knows for this city — and shows none rather than guessing.</span>
                  </label>
                  <label className="block">Dates
                    <DateRangePicker
                      start={l.arrive_date} end={l.depart_date}
                      startLabel="Arrive" endLabel="Depart"
                      onChange={(a, d) => updateLeg(l, { arrive_date: a, depart_date: d })}
                    />
                  </label>
                  {/* Local time in this city. Optional — the planner only uses a time you give it. */}
                  <div className="two-col">
                    <label className="block">Lands at
                      <TimeField
                        value={l.arrive_time} label={`Lands at, ${l.city}`}
                        onSave={(v) => updateLeg(l, { arrive_time: v })}
                      />
                    </label>
                    <label className="block">Leaves at
                      <TimeField
                        value={l.depart_time} label={`Leaves at, ${l.city}`}
                        onSave={(v) => updateLeg(l, { depart_time: v })}
                      />
                    </label>
                  </div>
                  <p className="hint">
                    Local times, both optional. Given one, the plan sizes that day around it — a late
                    landing becomes transfer and rest instead of sightseeing, an early departure sets
                    the last morning's alarm. Left blank, the day is planned as a normal full one.
                  </p>
                  <div className="row spread">
                    <span />
                    <button className="danger small" onClick={() => deleteLeg(l)}>Delete leg</button>
                  </div>
                  </fieldset>
                </div>
              )}
            </div>
          );
        })}
        {legs.length === 0 && <p className="hint">No legs yet{showAddLeg ? " — add your first city above" : ""}.</p>}
      </div>
      <p className="hint">
        Tip: the leg a place belongs to decides which day-range it can be scheduled in. Drag the grip handle to
        reorder. A one-way or multi-city trip is just legs without a return — set the trip type above accordingly.
      </p>
      </section>
      </div>
    </div>
  );
}
