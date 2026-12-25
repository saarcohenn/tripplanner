import { useLayoutEffect, useRef, useState, type InputHTMLAttributes, type TextareaHTMLAttributes } from "react";

type Own = "value" | "defaultValue" | "onChange" | "onBlur";
type Field = HTMLInputElement | HTMLTextAreaElement;
type Saved = {
  /** What's stored. */
  value: string | null;
  /** Resolves once it's stored and read again: from then on the field shows `value`. `from`: what was there
   *  when the typing began, which can be a save still on its way that `value` doesn't have yet. */
  onSave: (text: string, from: string) => unknown;
};

/**
 * A field that saves when it's left. Until something is typed in it, it shows what's stored: holding on
 * to its first value, it hid what somebody else saved meanwhile, and a tap in and out put the old value
 * back over it.
 */
function useSaved({ value, onSave }: Saved) {
  // Each with what was there before it. A draft is still in the field; `out` was left, and is on its way.
  type Typed = { text: string; from: string };
  const [{ draft, out }, set] = useState<{ draft?: Typed; out?: Typed }>({});
  const stored = value ?? "";
  const now = out?.text ?? stored;
  if (!out && draft?.text === stored) set({});
  const onBlur = (e: { target: Field }) => {
    // "100-150" in a number field reads as empty, which would clear the price: back to what's stored.
    if (e.target.validity.badInput) { e.target.value = now; return set({ out }); }
    if (!draft) return;
    if (draft.text === draft.from) return set({ out });
    set({ out: draft });
    void Promise.resolve(onSave(draft.text, draft.from)).then(
      () => set((s) => (s.out === draft ? { draft: s.draft } : s)),
      (e) => {
        // Not saved, it stays in the field, and leaving it once more tries again. App says why.
        set((s) => (s.out === draft ? { draft: { text: s.draft?.text ?? draft.text, from: draft.from } } : s));
        throw e;
      },
    );
  };
  // It can go away with the cursor in it: the trip was read again, and somebody else had given the place
  // another city. No blur comes then, so that counts as leaving it.
  const box = useRef<Field>();
  const leave = useRef(onBlur);
  useLayoutEffect(() => { leave.current = onBlur; });
  useLayoutEffect(() => () => {
    if (box.current && box.current === document.activeElement) leave.current({ target: box.current });
  }, []);
  return {
    value: draft?.text ?? now,
    onChange: (e: { target: Field }) => {
      box.current = e.target;
      const text = e.target.value;
      set((s) => ({ ...s, draft: { text, from: s.draft?.from ?? now } }));
    },
    onBlur,
  };
}

export default function SavedInput({ value, onSave, ...rest }: Saved & Omit<InputHTMLAttributes<HTMLInputElement>, Own>) {
  return <input {...rest} {...useSaved({ value, onSave })} />;
}

/** The same for longer text, as tall as what's in it: a one-line note shouldn't reserve three lines, and a
 *  three-line one shouldn't need scrolling. */
export function SavedTextarea({ value, onSave, ...rest }: Saved & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, Own>) {
  const field = useSaved({ value, onSave });
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => fit([box.current!]));
  useLayoutEffect(() => {
    const el = box.current!;
    boxes.add(el);
    return () => { boxes.delete(el); };
  }, []);
  return <textarea ref={box} {...rest} {...field} />;
}

const boxes = new Set<HTMLTextAreaElement>();
/** Measured together, so a page with a hundred notes is laid out once for them, not once for each. */
function fit(els: HTMLTextAreaElement[]) {
  els.forEach((el) => { el.style.height = "auto"; });
  const heights = els.map((el) => el.scrollHeight);
  els.forEach((el, i) => { el.style.height = `${heights[i]}px`; });
}
// A phone turned on its side has narrower or wider lines, and more or fewer of them. (A keyboard that opens
// changes only the height: measured then, a page scrolled to its end would jump.)
let width = window.innerWidth;
window.addEventListener("resize", () => {
  if (window.innerWidth === width) return;
  width = window.innerWidth;
  fit([...boxes]);
});
