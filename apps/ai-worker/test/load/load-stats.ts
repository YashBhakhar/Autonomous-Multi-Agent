// nearest-rank percentile, p in 0..100
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]!;
}

// bullmq's limiter is a fixed window, so 2 × max starts can legitimately land within
// durationMs across a window edge. slackMs covers the gap between redis counting a
// start and us seeing its active event.
export function limiterViolation(
  startTimes: number[],
  max: number,
  durationMs: number,
  slackMs = 250,
): { at: number; started: number; allowed: number } | null {
  const starts = [...startTimes].sort((a, b) => a - b);
  const first = starts[0];
  if (first === undefined) return null;
  for (let i = 0; i < starts.length; i++) {
    const elapsed = starts[i]! - first + slackMs;
    const allowed = max * (Math.floor(elapsed / durationMs) + 1);
    if (i + 1 > allowed) return { at: starts[i]! - first, started: i + 1, allowed };
  }
  return null;
}

// little's law: with every slot full, throughput = concurrency / time per job
export function throughputCeilings(opts: {
  concurrency: number;
  rateMax: number;
  rateDurationMs: number;
  /** median, in ms */
  processingMs: number;
}): { limiter: number; concurrency: number; bottleneck: "limiter" | "concurrency" } {
  const limiter = opts.rateMax / (opts.rateDurationMs / 1000);
  const concurrency = opts.concurrency / (Math.max(opts.processingMs, 1) / 1000);
  return { limiter, concurrency, bottleneck: limiter <= concurrency ? "limiter" : "concurrency" };
}

export function bar(value: number, maxValue: number, width = 30): string {
  const filled = maxValue > 0 ? Math.round((Math.min(value, maxValue) / maxValue) * width) : 0;
  return "█".repeat(filled) + "·".repeat(width - filled);
}

export function countStatuses(statuses: number[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const s of statuses) counts[s] = (counts[s] ?? 0) + 1;
  return counts;
}
