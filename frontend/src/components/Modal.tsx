import type { ReactNode } from "react";
import { useDialog } from "../popups";

/**
 * A dialog over the page: a card in the middle, a sheet from the bottom edge on a phone (.modal in
 * styles.css). Render it only while it's open. Escape and a tap outside close it, and `label`
 * names it to a screen reader, so pass the words of its heading.
 */
export default function Modal({ label, className = "", onClose, children }: {
  label: string;
  className?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const box = useDialog<HTMLDivElement>(true, onClose);
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className={`modal ${className}`} ref={box} tabIndex={-1}
        role="dialog" aria-modal="true" aria-label={label} onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
