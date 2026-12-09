/**
 * A ranked list of bars in one neutral ink, biggest first.
 *
 * For a breakdown that sits next to a coloured one: cities are a second category on the
 * Expenses page, and giving them the chart hues too would make "Kyoto" the same blue as
 * "flights". So they're told apart by label and length instead, and colour keeps one meaning.
 */
export type Bar = { label: string; value: number };

export default function RankedBars({ bars, format, max = 6, label }: {
  bars: Bar[];
  format: (value: number) => string;
  /** Rows to show before the rest fold into one "N more" row. */
  max?: number;
  /** Accessible name for the list, e.g. "Spending by city". */
  label: string;
}) {
  const sorted = bars.filter((b) => b.value > 0).sort((a, b) => b.value - a.value);
  if (!sorted.length) return <p className="hint">Nothing yet.</p>;

  const total = sorted.reduce((s, b) => s + b.value, 0);
  const shown = sorted.slice(0, max);
  const rest = sorted.slice(max);
  if (rest.length) {
    shown.push({ label: `${rest.length} more`, value: rest.reduce((s, b) => s + b.value, 0) });
  }
  const top = Math.max(...shown.map((b) => b.value));

  return (
    <ol className="ranked-bars" aria-label={label}>
      {shown.map((b) => (
        <li key={b.label}>
          <span className="rb-label" dir="auto">{b.label}</span>
          <span className="rb-value">
            {format(b.value)} <span className="rb-pct">{Math.round((b.value / total) * 100)}%</span>
          </span>
          <span className="rb-track" aria-hidden="true">
            <span className="rb-fill" style={{ width: `${Math.max(2, (b.value / top) * 100)}%` }} />
          </span>
        </li>
      ))}
    </ol>
  );
}
