import { useLayoutEffect, useRef, useState, type InputHTMLAttributes, type TextareaHTMLAttributes } from "react";

type Own = "value" | "defaultValue" | "onChange" | "onBlur";
type Saved = {
  /** What's stored. */
  value: string | null;
  /** Resolves once it's stored and read again: from then on the field shows `value`. */
  onSave: (text: string) => unknown;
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
  return {
    value: draft?.text ?? now,
    onChange: (e: { target: { value: string } }) => {
      const text = e.target.value;
      set((s) => ({ ...s, draft: { text, from: s.draft?.from ?? now } }));
    },
    onBlur: () => {
      if (!draft) return;
      if (draft.text === draft.from) return set({ out });
      set({ out: draft });
      void Promise.resolve(onSave(draft.text)).then(
        () => set((s) => (s.out === draft ? { draft: s.draft } : s)),
        (e) => {
          // Not saved, it stays in the field, and leaving it once more tries again. App says why.
          set((s) => (s.out === draft ? { draft: { text: s.draft?.text ?? draft.text, from: draft.from } } : s));
          throw e;
        },
      );
    },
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
  useLayoutEffect(() => {
    const el = box.current!;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  });
  return <textarea ref={box} {...rest} {...field} />;
}
