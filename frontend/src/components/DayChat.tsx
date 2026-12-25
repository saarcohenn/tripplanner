import { useEffect, useRef, useState } from "react";
import {
  Check, Eraser, Hourglass, MapPin, Search, Send, Sparkles, TriangleAlert, Undo2,
} from "lucide-react";
import { api } from "../api";
import { fmtDayLabel } from "../plan";
import { same } from "../planMerge";
import { planStore, usePlan } from "../planStore";
import type { ChatMessage, ChatProposal, ChatTurn, PlanDay } from "../types";

const NONE: ChatMessage[] = [];

/**
 * Editing one day by conversation.
 *
 * The chat never writes to the plan. It comes back with a proposed replacement for the day, shown
 * next to what's there now, and nothing happens until it's accepted. Places it offers come from a
 * real Google Places search or a Maps list you gave it — the model picks the search, Google picks
 * the places, so nothing here is recalled from the model's own head.
 */
export default function DayChat({ tripId, day, llmReady, onApply }: {
  tripId: number;
  day: PlanDay;
  llmReady: boolean;
  onApply: (proposal: ChatProposal, dayId: string) => Promise<void>;
}) {
  // Per day, so another day is another conversation, and an answer goes to the one it was asked in.
  const store = planStore(tripId);
  const {
    messages = NONE, working: busy = false, proposal = null, on, searched = [], error = null, draft: text = "",
  } = usePlan(tripId).chats[day.id] ?? {};
  const setText = (draft: string) => store.chat(day.id, { draft });
  const [applying, setApplying] = useState<string | null>(null); // the day's id
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const thread = () => store.get().chats[day.id]?.messages;
    const had = thread();
    // In the background: a history that can't load right now mustn't put the whole app offline.
    api.get<{ messages: ChatMessage[] }>(`/trips/${tripId}/plan/chat?day_id=${encodeURIComponent(day.id)}`, { background: true })
      .then((r) => { if (thread() === had) store.chat(day.id, { messages: r.messages }); }) // unless an answer came first
      .catch(() => { /* an empty thread is the normal case */ });
  }, [store, tripId, day.id]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [messages, busy, proposal]);

  const now = () => store.get().doc?.days.find((d) => d.id === day.id);

  async function send() {
    const msg = text.trim();
    if (!msg || busy) return;
    store.chat(day.id, { working: true, proposal: null, error: null, draft: "" });
    try {
      await store.save(); // it reads what's saved
      store.chat(day.id, { on: now() });
      const r = await api.add<ChatTurn>(`/trips/${tripId}/plan/chat`, { day_id: day.id, message: msg }, { quiet: true });
      store.chat(day.id, { working: false, messages: r.messages, proposal: r.proposal, searched: r.searched || [] });
    } catch (e: any) {
      // Back in the box, in front of what has been typed there since.
      const since = store.get().chats[day.id]?.draft;
      store.chat(day.id, { working: false, error: e.message, draft: [msg, since].filter(Boolean).join("\n") });
    }
  }

  async function accept() {
    if (!proposal) return;
    if (!same(on, now())
      && !window.confirm("This day has changed since you asked. The proposed day replaces all of it, the new changes too. Use it anyway?")) return;
    setApplying(day.id);
    store.chat(day.id, { error: null });
    try {
      await onApply(proposal, day.id);
      store.chat(day.id, { proposal: null });
    } catch (e: any) {
      store.chat(day.id, { error: e.message });
    } finally {
      setApplying(null);
    }
  }

  async function clearThread() {
    if (!window.confirm("Clear this day's conversation?")) return;
    await api.del(`/trips/${tripId}/plan/chat?day_id=${encodeURIComponent(day.id)}`);
    store.chat(day.id, { messages: [], proposal: null, searched: [], error: null });
  }

  return (
    <div className="day-chat">
      <div className="row spread">
        <h3 className="icon-line"><Sparkles size={14} className="ai-mark" /> Edit this day by chat</h3>
        {messages.length > 0 && (
          <button className="small btn-icon" onClick={clearThread}><Eraser size={12} /> Clear</button>
        )}
      </div>

      <div className="chat-log" ref={logRef}>
        {messages.length === 0 && !busy && (
          <div className="chat-empty">
            <p className="hint">Tell it what to change. It can:</p>
            <ul className="hint">
              <li>rework the day from a Google Maps list — paste the share link</li>
              <li>find something specific nearby ("somewhere near Shibuya that sells vintage denim")</li>
              <li>reorder, retime, shorten, or drop what's already here</li>
            </ul>
            <p className="hint">
              It can only schedule places already on your trip, or ones a real search turned up —
              it never names somewhere from memory.
            </p>
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} className={`chat-msg ${m.role}`} dir="auto">{m.content}</div>
        ))}
        {busy && (
          <div className="chat-msg assistant pending icon-line">
            <Hourglass size={12} className="spin-slow" /> Working on {fmtDayLabel(day.date)}…
          </div>
        )}
      </div>

      {searched.length > 0 && (
        <p className="hint icon-line">
          <Search size={12} /> Searched: {searched.map((s) => `“${s}”`).join(", ")}
        </p>
      )}
      {error && <div className="alert small icon-line"><TriangleAlert size={12} /> {error}</div>}

      {proposal && (
        <div className="chat-proposal">
          <div className="row spread">
            <strong>Proposed day</strong>
            <span className="hint">{proposal.items.length} items · wake {proposal.wake_time}</span>
          </div>
          {proposal.new_places.length > 0 && (
            <div className="chat-new-places">
              <span className="hint">New to your trip, if you accept:</span>
              {proposal.new_places.map((p) => (
                <div className="chat-new-place" key={p.ref}>
                  <MapPin size={12} />
                  <span className="grow" dir="auto">
                    <strong>{p.name}</strong>
                    {p.address && <span className="hint"> · {p.address}</span>}
                  </span>
                  <span className="chat-via">{p.via}</span>
                </div>
              ))}
            </div>
          )}
          <ol className="chat-items">
            {proposal.items.map((it, i) => (
              <li key={i} dir="auto">
                <span className="time">{it.time}</span>
                <span className="grow">
                  {it.title}
                  {it.new_place_ref && <span className="chat-badge">new</span>}
                  {it.pinned && <span className="chat-badge fixed">fixed</span>}
                </span>
                <span className="hint nowrap">{it.duration_min ? `${it.duration_min}m` : ""}</span>
              </li>
            ))}
          </ol>
          <div className="row">
            <button className="primary btn-icon" onClick={accept} disabled={!!applying}>
              <Check size={14} /> {applying === day.id ? "Applying…" : "Use this day"}
            </button>
            <button className="btn-icon" onClick={() => store.chat(day.id, { proposal: null })} disabled={!!applying}>
              <Undo2 size={14} /> Keep what I have
            </button>
          </div>
        </div>
      )}

      <div className="chat-input">
        <textarea
          dir="auto" rows={2} value={text} placeholder="Replan this day from https://maps.app.goo.gl/…"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }}
        />
        <button className="primary icon-btn" onClick={send} aria-label="Send"
          disabled={busy || !llmReady || !text.trim()}
          title={llmReady ? "Send (Ctrl/Cmd + Enter)" : "Add an LLM key in Profile first"}>
          <Send size={15} />
        </button>
      </div>
    </div>
  );
}
