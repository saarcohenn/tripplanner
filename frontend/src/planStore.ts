// The open plans, and their way to the server. It lives outside React because an edit has to
// outlive the page it was made on: leaving Plan, or the trip, used to drop whatever hadn't been
// saved yet. Each trip has one store, and everything that reads or writes its plan goes through it.

import { useSyncExternalStore } from "react";
import { api } from "./api";
import { connection, OfflineError, probeServer, readOnly } from "./connection";
import { ensureDayIds } from "./plan";
import { answer, heldAfter, mergePlans, same, withHeld, type Held, type InHand } from "./planMerge";
import type { ChatMessage, ChatProposal, PlanDay, PlanDoc, PlanRow } from "./types";

/** Which version of a plan something is about. `revision` is missing on a copy an older release kept. */
export type PlanMark = { id: number; revision?: number };

/** A day's chat (DayChat): the thread, and how the last question went. */
export type DayTalk = {
  messages?: ChatMessage[];
  working?: boolean;
  proposal?: ChatProposal | null;
  /** The day as it was when it was asked about: what's changed in it since isn't replaced unseen. */
  on?: PlanDay;
  searched?: string[];
  error?: string | null;
  /** What is in the box, a message that didn't get through included. */
  draft?: string;
};

export type PlanView = {
  /** The plan as it's on screen, edits not saved yet included. null: there is none. */
  doc: PlanDoc | null;
  /** "saving" from the first keystroke, not from the request: until it's "saved", it isn't. */
  status: "idle" | "saving" | "saved" | "error";
  error: { message: string; /** saves by itself when the connection is back */ offline: boolean; /** never will */ refused: boolean } | null;
  /** Days somebody else changed too, in the same part: their version of it, until the person picks. */
  held: Held;
  /** By day. Here because an answer takes a while: another day may be open by then, or another page. */
  chats: Record<string, DayTalk>;
};

/** Typing stops this long before a save goes out. */
const QUIET_MS = 500;
/** After the cursor leaves a stop: time for the tap that took it away to land on what it was aimed at. */
const LET_GO_MS = 400;
/** A save that hangs keeps the next ones waiting. Given up after this long, then twice, three and
 *  four times as long, since a big plan on one bar may really need it. */
const GIVE_UP_MS = 30_000;
/** Somebody else's version that couldn't be read is asked for again after this long. */
const ASK_AGAIN_MS = 20_000;

const mark = (row: PlanMark | null): PlanMark | null => (row ? { id: row.id, revision: row.revision } : null);
/** A new plan is a new row, an edit a higher revision of the same one. */
const older = (a: PlanMark | null, b: PlanMark | null) =>
  (a?.id ?? 0) < (b?.id ?? 0) || (a?.id === b?.id && (a?.revision ?? 0) < (b?.revision ?? 0));

/** null for a plan that can't be shown, which Plan treats as no plan yet instead of crashing on it. */
function parse(row: PlanRow | null): PlanDoc | null {
  try {
    const doc = row ? (JSON.parse(row.plan_json) as PlanDoc) : null;
    return doc && Array.isArray(doc.days) ? ensureDayIds(doc) : null;
  } catch {
    return null;
  }
}

/** What App does for the stores: read a trip again, after a save or when somebody else made one.
 *  It fails when no answer came, twice (quietly in api.ts). */
let reread: (tripId: number, saved: boolean) => Promise<unknown> = async () => {};

/** This app and which of its saves: the plan keeps the last one of each app (PUT /plan). */
const APP = Math.random().toString(36).slice(2, 10);
let nth = 0;

class PlanStore {
  view: PlanView = { doc: null, status: "idle", error: null, held: {}, chats: {} };
  private listeners = new Set<() => void>();
  /** The plan as the server last said it was, which edits are made on. null: not read yet. */
  private base: { mark: PlanMark | null; doc: PlanDoc | null } | null = null;
  /** A save that got no answer: it may be on the server, which knows it by its name. It goes out
   *  again, as it was, first. */
  private sent: { plan: PlanDoc; save: string } | null = null;
  private timer = 0;
  private retry = 0;
  /** Saves in a row that went out and didn't get through. */
  private lost = 0;
  private again = false;
  private saving: Promise<void> | null = null;
  /** The save on the road. Let go of when the session ends: its late 401 would end the next one too. */
  private out: AbortController | null = null;
  /** What is being typed in or dragged about, and a row that came in meanwhile. */
  private inHand: InHand | null = null;
  private letGo = 0;
  private later: { row: PlanRow | null } | null = null;
  /** The version the server last spoke of, and the one the trip was last read again for. */
  private heard: PlanMark | null = null;
  private asked: PlanMark | null = null;
  private reading = false;
  private ask = 0;
  private closed = false;

  constructor(private tripId: number) {}

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => { this.listeners.delete(l); };
  };
  get = () => this.view;
  private set(next: Partial<PlanView>) {
    this.view = { ...this.view, ...next };
    this.listeners.forEach((l) => l());
  }

  // ---------- from the server ----------

  /**
   * A trip that was just read. A read that set out before the last save comes back older than what's
   * here, and so does the copy kept for the road: neither replaces anything. While a save is out, or
   * the cursor is in one of the day's stops, it waits its turn.
   */
  adopt(row: PlanRow | null) {
    if (this.saving || this.inHand) {
      if (!this.later || !older(row, this.later.row)) this.later = { row };
      return;
    }
    if (this.base && older(row, this.base.mark)) return;
    this.take(row);
    // An open choice goes with its day when a new plan lacks that day. My version of it stays, and is
    // saved: it was on this screen only, under the word "saved".
    if (this.view.status !== "error" && !this.timer && this.unsaved()) return void this.save();
    this.follow();
  }

  /** The server's version, with the edits not saved yet put back on top. */
  private take(row: PlanRow | null) {
    const theirs = parse(row);
    const { doc, held } = this.view;
    let was = this.base;
    this.base = { mark: mark(row), doc: theirs };
    // Only a newer version says whether the save without an answer got there. If it did, what is
    // edited here since was made on that, and so was what somebody else saved.
    if (older(was?.mark ?? null, this.base.mark)) {
      if (this.sent && row?.saves?.split(" ").includes(this.sent.save)) was = { mark: null, doc: this.sent.plan };
      this.sent = null;
    }
    if (was && same(was.doc, theirs)) return; // nothing new in it: what's on screen isn't touched
    if (!was || !doc || same(doc, was.doc)) this.set({ doc: same(doc, theirs) ? doc : theirs, held: {} });
    // With the plan gone, the edits not saved yet are all there is of it: they stay.
    else if (theirs) this.set(mergePlans(was.doc, doc, theirs, { held, inHand: this.inHand }));
  }

  /** The server says which version it has: on connecting, and after every save by anyone. */
  announced(at: PlanMark | null) {
    this.heard = at;
    this.follow();
  }

  /**
   * Reads the trip again when somebody else's save is newer. Not while an edit of ours waits or is on
   * its way: that save is refused, and the refusal brings the newer plan. And once per version, so an
   * answer that is behind (something on the way kept an old one) can't set it going round.
   */
  private follow() {
    const have = this.later && !older(this.later.row, this.base?.mark ?? null) ? this.later.row : this.base?.mark ?? null;
    if (!this.base || this.saving || this.timer || this.reading) return;
    if (!older(have, this.heard) || !older(this.asked, this.heard)) return;
    this.asked = this.heard;
    this.reading = true;
    window.clearTimeout(this.ask);
    reread(this.tripId, false).then(() => {
      this.reading = false;
      this.follow(); // saved again while this was reading
    }, () => {
      this.reading = false;
      this.asked = null;
      // Offline by then, App reads the trip itself once it's back.
      this.ask = window.setTimeout(() => { if (!connection.get().offline) this.follow(); }, ASK_AGAIN_MS);
    });
  }

  // ---------- edits ----------

  edit(doc: PlanDoc) {
    const { doc: was, held } = this.view;
    this.set({ doc, held: was ? heldAfter(held, was, doc) : held, status: "saving", error: null });
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => { void this.save(); }, QUIET_MS);
  }

  /** The cursor is in a field of this day, or one of its stops is being dragged. */
  hold(dayId: string, part: InHand["part"]) {
    window.clearTimeout(this.letGo);
    this.inHand = { dayId, part };
  }

  release() {
    window.clearTimeout(this.letGo);
    this.letGo = window.setTimeout(() => { this.inHand = null; this.settle(); }, LET_GO_MS);
  }

  /** The choice on a day two people changed: this one goes out over theirs, or theirs comes in. */
  choose(dayId: string, whose: "mine" | "theirs") {
    const { doc, held } = this.view;
    if (!doc || !held[dayId]) return;
    this.set(answer({ doc, held }, dayId, whose));
    void this.save();
  }

  chat(dayId: string, now: DayTalk) {
    const { chats } = this.view;
    this.set({ chats: { ...chats, [dayId]: { ...chats[dayId], ...now } } });
  }

  /** Back to the plan as it's saved, for someone who can no longer change it. */
  discard() {
    window.clearTimeout(this.timer);
    window.clearTimeout(this.retry);
    this.timer = this.retry = 0;
    this.sent = null;
    this.set({ doc: this.base?.doc ?? null, held: {}, status: "idle", error: null });
  }

  // ---------- saving ----------

  /** A change that isn't saved yet, or a choice still open: what closing the app would lose. */
  pending(): boolean {
    const { status, error, held } = this.view;
    return status === "saving" || !!error || Object.keys(held).length > 0;
  }

  private unsaved(): boolean {
    const { doc, held } = this.view;
    return !!this.base && !!doc && (!!this.sent || !same(withHeld(doc, held), this.base.doc));
  }

  /** Saves what is waiting now, without the pause. Resolves once that has worked, or hasn't. */
  save(): Promise<void> {
    window.clearTimeout(this.timer);
    window.clearTimeout(this.retry);
    this.timer = this.retry = 0;
    this.again = true;
    return (this.saving ??= this.send().finally(() => { this.saving = null; this.settle(); }));
  }

  /** One request at a time: two on the road at once could land in the wrong order. */
  private async send() {
    let news = false; // the plan App last read is no longer the saved one
    let stuck = 0;
    while (this.again && !this.closed) {
      this.again = false;
      // What somebody else saved, held back while the cursor is in a field. Made on the version before
      // it, this save would only be refused, and an app that is being closed can't put the two together
      // any more. (With nothing to save, it goes on waiting for the cursor to leave.)
      if (this.later && this.base && this.unsaved() && older(this.base.mark, mark(this.later.row))) {
        const { row } = this.later;
        this.later = null;
        this.take(row);
      }
      const { doc, held } = this.view;
      if (!this.base || !doc || !this.unsaved()) break;
      const now = this.sent ?? { plan: withHeld(doc, held), save: `${APP}-${++nth}` };
      this.set({ status: "saving", error: null });
      const out = (this.out = new AbortController());
      const giveUp = window.setTimeout(() => out.abort(), Math.min(this.lost + 1, 4) * GIVE_UP_MS);
      try {
        const row = await api.put<PlanRow>(`/trips/${this.tripId}/plan`, { ...now, mode: "manual", base: this.base.mark },
          // "background": one lost save doesn't put the app offline, which would close the field being
          // typed in.
          { background: true, keepalive: true, signal: out.signal });
        if (this.closed) return;
        // What went out again was the save without an answer: anything newer goes now.
        if (this.sent) { this.sent = null; this.again = true; }
        news = true;
        this.lost = 0;
        // What was sent is what's there now, plus anything the server filled in.
        this.base = { mark: this.base.mark, doc: now.plan };
        this.take(row);
      } catch (e) {
        if (this.closed) return;
        const { status, body } = e as { status?: number; body?: { plan?: PlanRow | null } };
        // Somebody else was first, however often: theirs comes in, and mine goes again on top of it.
        // Turned down with nothing newer to show for it, only a few times.
        if (status === 409 && body?.plan !== undefined && (older(this.base?.mark ?? null, mark(body.plan)) || ++stuck < 5)) {
          news = true;
          this.lost = 0;
          // The one that is there may be this very save: a browser sends one again by itself when the
          // connection breaks, and only the second answer gets here.
          this.sent = now;
          this.take(body.plan);
          this.sent = null;
          this.again = true;
          continue;
        }
        if (e instanceof OfflineError) {
          if (e.sent) this.sent = now;
          // Often only this one was lost. While TripPlanner answers, it goes again without a word,
          // twice; if it doesn't, this is what tells the app that it's offline.
          const up = await probeServer();
          if (this.closed) return;
          if (e.sent || up) this.lost += 1;
          if (up && this.lost < 3) { this.again = true; continue; }
        }
        // The trip is gone, or not shared with this account any more: no save will ever work, and
        // App says so once it has read the trip again.
        if (status === 404) {
          this.discard();
          void reread(this.tripId, false).catch(() => {});
          return;
        }
        this.set({ status: "error", error: { message: (e as Error).message, offline: e instanceof OfflineError, refused: status === 403 } });
        this.resume();
        return;
      } finally {
        window.clearTimeout(giveUp);
      }
    }
    if (this.closed) return;
    if (!this.unsaved() && this.view.status !== "idle") this.set({ status: "saved", error: null });
    // Once per burst: the copy kept for the road is only refreshed by a read.
    if (news && !this.unsaved()) void reread(this.tripId, true).catch(() => {});
  }

  /** What had to wait for a save to finish, or for the cursor to leave. */
  private settle() {
    if (this.saving || this.inHand || this.closed) return;
    const { later } = this;
    this.later = null;
    if (later) this.adopt(later.row);
    this.follow();
  }

  /**
   * With a connection, what the lack of one kept from being saved goes now. A save that keeps getting
   * lost or turned away while everything else gets through (something on the way doesn't let it by)
   * waits longer each time.
   */
  resume() {
    if (readOnly() || !this.view.error?.offline || this.retry) return;
    const wait = this.lost < 2 ? 0 : Math.min(60_000, 5_000 * 2 ** (this.lost - 2));
    this.retry = window.setTimeout(() => { void this.save(); }, wait);
  }

  close() {
    this.closed = true;
    this.out?.abort();
    window.clearTimeout(this.timer);
    window.clearTimeout(this.retry);
    window.clearTimeout(this.letGo);
    window.clearTimeout(this.ask);
  }
}

const stores = new Map<number, PlanStore>();

export function planStore(tripId: number): PlanStore {
  let store = stores.get(tripId);
  if (!store) stores.set(tripId, (store = new PlanStore(tripId)));
  return store;
}

export function usePlan(tripId: number): PlanView {
  const store = planStore(tripId);
  return useSyncExternalStore(store.subscribe, store.get);
}

export const plans = {
  /** App says how a trip is read again. */
  onReread(fn: typeof reread) { reread = fn; },
  /** Everything not saved yet goes now: the app is going to the background, or logging out. */
  flush: () => Promise.all([...stores.values()].filter((s) => !s.get().error?.refused).map((s) => s.save())),
  /** Whether a change isn't saved yet, or waits for a choice: a reload would lose it. */
  unsaved: () => [...stores.values()].some((s) => s.pending()),
  /** Gives what isn't saved yet a few seconds: a save can hang for minutes while everything else
   *  gets through. Resolves to whether it all is, by then. */
  async settled(): Promise<boolean> {
    await Promise.race([plans.flush(), new Promise((r) => window.setTimeout(r, 4000))]);
    return !plans.unsaved();
  },
  /** Signed out: nothing of these plans stays, and no late answer brings one back. */
  clear() {
    stores.forEach((s) => s.close());
    stores.clear();
  },
};

let reloading = false;
/** Every Reload button. A change to the plan would go with the page, so it's saved first, and if that
 *  can't be done, that is said: once, however often it's tapped during the few seconds the save is given. */
export async function reloadApp() {
  if (reloading) return;
  reloading = true;
  try {
    if (await plans.settled()
      || window.confirm("Your last change to the plan isn't saved yet, and reloading loses it. Reload anyway?")) window.location.reload();
  } finally {
    reloading = false;
  }
}

connection.subscribe(() => stores.forEach((s) => s.resume()));
// An app that's put away may never run again, and iOS sends only one of these when it closes one.
const flush = () => { void plans.flush(); };
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });
window.addEventListener("pagehide", flush);
