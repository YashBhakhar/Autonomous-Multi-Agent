// fixed locale so server and browser render the same string
export const formatNumber = (n: number) => n.toLocaleString("en-US");

export const formatCompact = (n: number) =>
  n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });

// avoid rounding 0.004 to "0%" or 0.996 to "100%"
export function formatPercent(rate: number | null): string {
  if (rate === null) return "—";
  if (rate > 0 && rate < 0.01) return "<1%";
  if (rate < 1 && rate > 0.99) return ">99%";
  return `${Math.round(rate * 100)}%`;
}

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

// server components only: in a client component the timezone difference causes a hydration mismatch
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
  queueMs: number | null;
  runMs: number | null;
  totalMs: number | null;
}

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

export function hostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

// guards hrefs against javascript: URLs even though the gateway already validates
export const isWebUrl = (url: string) => /^https?:\/\//i.test(url);
