/*
 * Phase 10.4: the arithmetic of the load test. Pure functions (no Redis, no
 * HTTP), so they are unit-tested in load-stats.test.ts.
 */

/** Nearest-rank percentile (p in 0..100) of `values`; null for no values. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]!;
}

/**
 * Checks that job STARTS never beat BullMQ's limiter: `max` starts per
 * `durationMs`. BullMQ's limiter is a FIXED window: the first start opens a
 * counter that expires after `durationMs`, and the next start after that opens
 * the next window. So by `t` ms after the first start, at most
 * `floor(t / durationMs) + 1` windows have opened, and at most `max` times that
 * many jobs have started. (A sliding-window check would be wrong: 2 × max
 * starts can legitimately happen within `durationMs`, across a window edge.)
 *
 * `slackMs` absorbs the gap between BullMQ counting a start (in Redis) and us
 * seeing its `active` event (in Node). Returns the first violation, or null.
 */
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

/**
 * The two ceilings on throughput (jobs per second), and which one binds.
 *  - limiter:     max / duration (BullMQ's queue-wide limiter)
 *  - concurrency: concurrency / seconds per job. LITTLE'S LAW: jobs in
 *    progress = throughput × time per job, so with `concurrency` slots always
 *    full, throughput = concurrency / time per job.
 * The lower one is the bottleneck: raising the other changes nothing.
 */
export function throughputCeilings(opts: {
  concurrency: number;
  rateMax: number;
  rateDurationMs: number;
  /** Median time a job spends being processed (ms). */
  processingMs: number;
}): { limiter: number; concurrency: number; bottleneck: "limiter" | "concurrency" } {
  const limiter = opts.rateMax / (opts.rateDurationMs / 1000);
  const concurrency = opts.concurrency / (Math.max(opts.processingMs, 1) / 1000);
  return { limiter, concurrency, bottleneck: limiter <= concurrency ? "limiter" : "concurrency" };
}

/** A fixed-width text bar for the queue-depth timeline: "██████····". */
export function bar(value: number, maxValue: number, width = 30): string {
  const filled = maxValue > 0 ? Math.round((Math.min(value, maxValue) / maxValue) * width) : 0;
  return "█".repeat(filled) + "·".repeat(width - filled);
}

/** Counts the HTTP statuses autocannon saw: { "202": 100 }. */
export function countStatuses(statuses: number[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const s of statuses) counts[s] = (counts[s] ?? 0) + 1;
  return counts;
}
