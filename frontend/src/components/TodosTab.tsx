import { useLayoutEffect, useRef, useState } from "react";
import { PartyPopper, Pencil, Plus, Sparkles, Trash2 } from "lucide-react";
import { api } from "../api";
import { saveField } from "../forms";
import type { Todo, TripDetail } from "../types";
import { DatePicker } from "./DateRangePicker";

const CATS = ["general", "booking", "documents", "packing", "money"];

export default function TodosTab({ detail, refresh }: { detail: TripDetail; refresh: () => Promise<void> }) {
  const { trip, todos } = detail;
  const [text, setText] = useState("");
  const [cat, setCat] = useState("general");
  const [due, setDue] = useState("");
  // The tasks whose field is open, and what was typed in each over what. Until something is, the field shows
  // what's stored, also when somebody else changes that. The next one is opened while this one is being saved.
  type Edit = { draft?: string; from?: string };
  const [edits, setEdits] = useState<Record<number, Edit | undefined>>({});
  const setEdit = (t: Todo, e?: Edit) => setEdits((all) => ({ ...all, [t.id]: e }));
  const startEdit = (t: Todo) => setEdits((all) => ({ ...all, [t.id]: all[t.id] ?? {} }));

  async function add() {
    if (!text.trim()) return;
    await api.add(`/trips/${trip.id}/todos`, { text, category: cat, due_date: due || null });
    // Not what was typed meanwhile (see emptied in forms.ts).
    setText((t) => (t === text ? "" : t));
    setDue((d) => (d === due ? "" : d));
    await refresh();
  }

  async function patch(t: Todo, patchObj: Partial<Todo>, was?: Record<string, string>) {
    await saveField(`/todos/${t.id}`, patchObj, was);
    await refresh();
  }

  function leave(t: Todo) {
    const edit = edits[t.id];
    const v = edit?.draft?.trim();
    if (!v || v === edit!.from!.trim()) return setEdit(t);
    // Open until it's stored: not saved, it stays in the field, and leaving it once more tries again.
    void patch(t, { text: v }, { text: edit!.from! }).then(() => setEdits((all) => (all[t.id] === edit ? { ...all, [t.id]: undefined } : all)));
  }
  // An iPhone can leave the cursor in a field when a button is tapped, and then the page goes away with it
  // there. No blur comes, so that counts as leaving it.
  const gone = useRef(() => {});
  useLayoutEffect(() => {
    gone.current = () => todos.filter((t) => document.activeElement?.id === `todo-${t.id}`).forEach(leave);
  });
  useLayoutEffect(() => () => gone.current(), []);

  async function remove(t: Todo) {
    await api.del(`/todos/${t.id}`);
    await refresh();
  }

  const open = todos.filter((t) => !t.done);
  const done = todos.filter((t) => t.done);

  function renderTodo(t: Todo) {
    const edit = edits[t.id];
    return (
      // Four stable children — lead, task, metadata, actions — so a phone can lay the row
      // out as "task on top, its category and date underneath" without the optional AI mark
      // shifting anything.
      <div className={`todo${t.done ? " done" : ""}`} key={t.id}>
        {/* A label, so the 44px hit area drawn around the checkbox on phones (styles.css)
            toggles it. Named on the input itself: the label's only content is the AI mark. */}
        <label className="todo-lead">
          <input type="checkbox" checked={!!t.done} aria-label={`Mark "${t.text}" done`}
            onChange={() => patch(t, { done: t.done ? 0 : 1 })} />
          {t.source === "ai" && <Sparkles size={11} className="ai-mark" aria-label="Extracted by AI from your conversation" />}
        </label>

        {/* Plain text until you ask to edit it: an input can only ever show one clipped line,
            and the task is the one thing in the row that has to be readable in full. */}
        {edit ? (
          <input
            id={`todo-${t.id}`} dir="auto" className="todo-text-input" aria-label="To-do" value={edit.draft ?? t.text} autoFocus
            onChange={(e) => setEdit(t, { draft: e.target.value, from: edit.from ?? t.text })}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              else if (e.key === "Escape") setEdit(t);
            }}
            onBlur={() => leave(t)}
          />
        ) : (
          <span className="todo-text" dir="auto" onDoubleClick={() => startEdit(t)}>{t.text}</span>
        )}

        <span className="todo-meta">
          <select className="subtle" value={t.category} aria-label={`Category of "${t.text}"`} onChange={(e) => patch(t, { category: e.target.value })}>
            {CATS.map((c) => <option key={c}>{c}</option>)}
          </select>
          <DatePicker value={t.due_date} label="Due date" onChange={(v) => patch(t, { due_date: v })} />
        </span>

        <span className="todo-actions">
          <button className="icon-edit" onClick={() => startEdit(t)} aria-label={`Edit "${t.text}"`}>
            <Pencil size={14} />
          </button>
          <button className="icon-del" onClick={() => remove(t)} aria-label={`Delete "${t.text}"`}>
            <Trash2 size={15} />
          </button>
        </span>
      </div>
    );
  }

  return (
    <div className="pad narrow">
      <h2>Todo list</h2>
      <div className="add-row todo-add">
        <input
          dir="auto" className="todo-add-text" placeholder="e.g. Book Airbnb in Kyoto" value={text}
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()}
        />
        <select className="todo-add-cat" value={cat} aria-label="Category" onChange={(e) => setCat(e.target.value)}>
          {CATS.map((c) => <option key={c}>{c}</option>)}
        </select>
        <span className="todo-add-date">
          <DatePicker value={due || null} label="Due date" onChange={(v) => setDue(v || "")} />
        </span>
        <button className="fab-add" onClick={add} aria-label="Add todo" title="Add todo"><Plus size={18} /></button>
      </div>

      <div className="todo-list-wide">{open.map(renderTodo)}</div>
      {open.length === 0 && <p className="hint icon-line"><PartyPopper size={13} /> Nothing left to do</p>}

      {done.length > 0 && <h3>Done</h3>}
      <div className="todo-list-wide">{done.map(renderTodo)}</div>
    </div>
  );
}
