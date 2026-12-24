import { TriangleAlert } from "lucide-react";
import { fmtDayLabel } from "../plan";
import type { DayParts } from "../planMerge";
import { Said } from "./OfflineBanner";

/**
 * A day changed here and somewhere else at once, in the same part of it. The other version is the
 * saved one and stays so until one of the two is picked: nobody's work goes without a look at it.
 */
export default function ChangedElsewhere({ date, other, onOpen, onChoose }: {
  date: string;
  /** The other version, of only the parts that differ. */
  other: DayParts;
  /** Opens the day. Left out for the one that's open. */
  onOpen?: () => void;
  onChoose: (whose: "mine" | "theirs") => void;
}) {
  const label = fmtDayLabel(date) || "A day"; // a trip without dates can have days without a name
  return (
    <div className="alert">
      <div className="icon-line">
        <TriangleAlert size={13} />
        <Said>
          {onOpen ? <button className="alert-date" onClick={onOpen}>{label}</button> : <strong>{label}</strong>} was
          also changed somewhere else while you were editing it. Your version isn't saved until you choose.
        </Said>
      </div>
      <details>
        <summary>See the other version</summary>
        {"wake_time" in other && <p className="hint">Wake {other.wake_time || "not set"}</p>}
        {"summary" in other && <p className="hint" dir="auto">{other.summary || "No summary"}</p>}
        {"items" in other && (other.items?.length ? (
          <ol className="chat-items">
            {other.items.map((it, i) => (
              <li key={i}>
                <span className="time">{it.time}</span>
                <span className="grow" dir="auto">
                  {it.title}
                  {(it.details || it.tip) && <span className="hint"> · {[it.details, it.tip].filter(Boolean).join(" · ")}</span>}
                </span>
                <span className="hint nowrap">{it.kind}{it.duration_min ? ` · ${it.duration_min}m` : ""}</span>
              </li>
            ))}
          </ol>
        ) : <p className="hint">Nothing scheduled.</p>)}
      </details>
      <div className="row wrap">
        <button className="small" onClick={() => onChoose("mine")}>Keep mine</button>
        <button className="small" onClick={() => onChoose("theirs")}>Use the other version</button>
      </div>
    </div>
  );
}
