import type { ReactNode } from "react";

const MARK = "bg-[#2a78d6] dark:bg-[#3987e5]";
const TRACK = "bg-[#cde2fb] dark:bg-[#184f95]";

export function StatTile({
  label,
  value,
  detail,
  children,
}: {
  label: string;
  value: string;
  detail?: ReactNode;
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

/** value is a 0–1 share */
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
      {percent > 0 && (
        <div className={`h-full rounded-full ${MARK}`} style={{ width: `${percent}%` }} />
      )}
    </div>
  );
}

export interface BarRow {
  label: string;
  /** null = no data, not zero */
  value: number | null;
  text: string;
  hint?: string;
}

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
