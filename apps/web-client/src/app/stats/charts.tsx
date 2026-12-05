import type { ReactNode } from "react";

/*
 * Phase 9.4: the stats page's building blocks. Plain HTML + CSS, rendered on
 * the server: a handful of bars needs no chart library, and every number is
 * also printed as text (labels, or the table), so nothing depends on colour,
 * hover or JavaScript.
 *
 * One hue (blue) for every data mark: each chart shows ONE measure, so colour
 * carries no identity, and the bars' lengths do the work. Status colours
 * (amber) are kept for warnings, always with an icon and words.
 */

/** Data mark and its track: the same blue ramp, light and dark mode. */
const MARK = "bg-[#2a78d6] dark:bg-[#3987e5]";
const TRACK = "bg-[#cde2fb] dark:bg-[#184f95]";

/** A headline number: label, value, and the context that makes it honest. */
export function StatTile({
  label,
  value,
  detail,
  children,
}: {
  label: string;
  value: string;
  /** What the value is out of ("3 of 8 lookups"): a rate without its n misleads. */
  detail?: ReactNode;
  /** An optional figure under the value (a meter). */
  children?: ReactNode;
}) {
  return (
    <div className="space-y-2 rounded-md border border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900">
      <p className="text-xs text-zinc-500">{label}</p>
      <p className="text-2xl font-semibold tracking-tight">{value}</p>
      {children}
      {detail && <p className="text-xs text-zinc-500">{detail}</p>}
    </div>
  );
}

/** A share of a whole (0–1): the fill on a lighter track of the same hue. */
export function Meter({ value, label }: { value: number | null; label: string }) {
  const percent = value === null ? 0 : Math.min(100, Math.max(0, value * 100));
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(percent)}
      className={`h-2 overflow-hidden rounded-full ${TRACK}`}
    >
      {/* A value of exactly 0 draws nothing (no sliver pretending to be data). */}
      {percent > 0 && (
        <div className={`h-full rounded-full ${MARK}`} style={{ width: `${percent}%` }} />
      )}
    </div>
  );
}

export interface BarRow {
  label: string;
  /** Null = no data: the row says so instead of drawing a zero bar. */
  value: number | null;
  /** The value as text, printed at the bar's tip. */
  text: string;
  /** Extra detail on hover ("95th percentile 45.3 s"). */
  hint?: string;
}

/**
 * Horizontal bars on one baseline, scaled to the largest value. Rows keep
 * the order given (the pipeline's order for steps): the order means something.
 */
export function BarList({ rows, label }: { rows: BarRow[]; label: string }) {
  const max = Math.max(0, ...rows.map((r) => r.value ?? 0));
  return (
    <ul aria-label={label} className="space-y-2">
      {rows.map((row) => {
        const width = row.value !== null && max > 0 ? (row.value / max) * 100 : 0;
        return (
          <li
            key={row.label}
            title={row.hint}
            className="grid grid-cols-[7.5rem_1fr] items-center gap-3 text-sm"
          >
            <span className="truncate text-zinc-600 dark:text-zinc-400">{row.label}</span>
            <span className="flex items-center gap-2">
              {width > 0 && (
                // 4px rounded data end, square at the baseline; ≤ 24px thick.
                <span
                  className={`h-3 rounded-r-[4px] ${MARK}`}
                  style={{ width: `max(2px, ${width * 0.75}%)` }}
                />
              )}
              <span className="text-xs whitespace-nowrap text-zinc-700 tabular-nums dark:text-zinc-300">
                {row.text}
              </span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** A section of the page: a heading, one line of explanation, the content. */
export function Panel({
  title,
  note,
  children,
}: {
  title: string;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-3 rounded-md border border-zinc-200 bg-white px-4 py-4 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold">{title}</h2>
        {note && <p className="text-xs text-zinc-500">{note}</p>}
      </div>
      {children}
    </section>
  );
}
