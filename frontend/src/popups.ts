import { useEffect, useRef, type RefObject } from "react";

/** What is open over the page, the newest last: Escape belongs to that one alone. */
const layers: { close: () => void }[] = [];

function onKeyDown(e: KeyboardEvent) {
  // defaultPrevented: something nearer the key used this Escape itself. isComposing: it only
  // drops a half-typed word. repeat: one press closes one pop-up, however long it's held.
  if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.repeat) return;
  e.preventDefault();
  layers[layers.length - 1].close();
}

/**
 * While `open`, Escape calls `onClose`, unless something else opened on top: that closes first.
 * For everything that opens over the page, a list of suggestions as much as a dialog. `button` is
 * what opened it, and gets the focus back when it can't have kept it.
 */
export function useEscape(open: boolean, onClose: () => void, button?: RefObject<HTMLElement>) {
  const latest = useRef(onClose);
  useEffect(() => { latest.current = onClose; });
  useEffect(() => {
    if (!open) return;
    const layer = { close: () => { latest.current(); button?.current?.focus(); } };
    if (layers.push(layer) === 1) document.addEventListener("keydown", onKeyDown);
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      if (!layers.length) document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, button]);
}

const STOPS = "a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex='0']";

/**
 * The above, and the keyboard's side of a dialog: put the returned ref on its box (which needs
 * tabIndex={-1}). Focus goes to the box as it opens, so its name is read out and a stray Enter
 * presses nothing; Tab goes round inside it; and closing gives the focus back to whatever had it,
 * unless a tap has already put it somewhere else.
 */
export function useDialog<T extends HTMLElement>(open: boolean, onClose: () => void) {
  const box = useRef<T>(null);
  useEscape(open, onClose);
  useEffect(() => {
    const el = box.current;
    if (!open || !el) return;
    const before = document.activeElement as HTMLElement | null;
    el.focus({ preventScroll: true });
    function onTab(e: KeyboardEvent) {
      if (e.key !== "Tab") return;
      const stops = [...el!.querySelectorAll<HTMLElement>(STOPS)].filter((s) => s.getClientRects().length > 0);
      const at = document.activeElement;
      const leaving = e.shiftKey ? at === stops[0] || at === el : at === stops[stops.length - 1];
      if (!leaving && stops.length) return;
      e.preventDefault();
      stops[e.shiftKey ? stops.length - 1 : 0]?.focus();
    }
    // The button that had the focus can go away under it (the AI is reading, a trip was deleted). The
    // page has it then, and this box no longer hears the key.
    const mine = layers[layers.length - 1]; // from useEscape above
    function onLost(e: KeyboardEvent) {
      if (e.key !== "Tab" || layers[layers.length - 1] !== mine) return;
      if (document.activeElement && document.activeElement !== document.body) return;
      e.preventDefault();
      el!.focus({ preventScroll: true });
    }
    el.addEventListener("keydown", onTab);
    document.addEventListener("keydown", onLost);
    return () => {
      el.removeEventListener("keydown", onTab);
      document.removeEventListener("keydown", onLost);
      const now = document.activeElement;
      if (!now || now === document.body || el.contains(now)) before?.focus({ preventScroll: true });
    };
  }, [open]);
  return box;
}
