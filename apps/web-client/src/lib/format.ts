// Display helpers for the job pages (9.1). Pure functions: unit-tested, and
// usable from Server and Client Components.

/** 1234567 → "1,234,567". A fixed locale, so server and browser agree. */
export const formatNumber = (n: number) => n.toLocaleString("en-US");

/** 950 → "950", 12_900 → "12.9K", 4_200_000 → "4.2M": for big standalone numbers (9.4). */
export const formatCompact = (n: number) =>
  n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });

/**
 * A rate (0–1) as a percentage (9.4). Null = no data: "—", never "0 %".
 * Whole percents, except near the ends, where rounding would lie:
 * 0.004 → "<1%" (not "0%": something happened), 0.996 → ">99%" (not "100%").
 */
export function formatPercent(rate: number | null): string {
  if (rate === null) return "—";
  if (rate > 0 && rate < 0.01) return "<1%";
  if (rate < 1 && rate > 0.99) return ">99%";
  return `${Math.round(rate * 100)}%`;
}

/**
 * A length of time, at a precision that suits its size:
 * 850 → "850 ms", 12_340 → "12.3 s", 125_000 → "2 min 05 s", 3_720_000 → "1 h 02 min".
 * Negative values (clocks that disagree, in rows from before 9.1) show as 0.
 */
export function formatDuration(ms: number): string {
  const t = Math.max(0, Math.round(ms));
  if (t < 1000) return `${t} ms`;
  if (t < 60_000) return `${(t / 1000).toFixed(1)} s`;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (t < 3_600_000) {
    const s = Math.round(t / 1000);
    return `${Math.floor(s / 60)} min ${pad(s % 60)} s`;
  }
  const min = Math.round(t / 60_000);
  return `${Math.floor(min / 60)} h ${pad(min % 60)} min`;
}

/**
 * "24 Nov 2026, 14:50:03", in the timezone of whoever renders it. Our pages
 * render dates in SERVER Components only, so that's the Next.js server's
 * timezone (the same machine here). A Client Component would render it twice,
 * on the server and in the browser, and a timezone difference would be a
 * hydration mismatch.
 */
export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export interface JobTiming {
  /** From submission until a worker picked it up. Null while queued. */
  queueMs: number | null;
  /** From the worker's first start until completed/failed. Includes retries and backoff. */
  runMs: number | null;
  /** From submission until completed/failed. */
  totalMs: number | null;
}

/**
 * The three durations a job's timestamps give (9.1). Each is null until both
 * of its ends exist. Queue time is worth showing on its own: a slow job may
 * have been WAITING (busy workers, the 429 pause from 7.4), not running.
 */
export function jobTiming(job: {
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}): JobTiming {
  const ms = (from: string | null, to: string | null) =>
    from && to ? Date.parse(to) - Date.parse(from) : null;
  return {
    queueMs: ms(job.createdAt, job.startedAt),
    runMs: ms(job.startedAt, job.finishedAt),
    totalMs: ms(job.createdAt, job.finishedAt),
  };
}

/** "example.com" from a URL; the URL itself if it doesn't parse. */
export function hostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/**
 * Only http(s) URLs become links. The gateway's schema already allows nothing
 * else, but a `javascript:` URL in an href runs code on click, so the page
 * doesn't rely on every row ever stored having passed that check.
 */
export const isWebUrl = (url: string) => /^https?:\/\//i.test(url);
