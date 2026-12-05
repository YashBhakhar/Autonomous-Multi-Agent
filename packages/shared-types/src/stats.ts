import { z } from "zod";

// rates are null when the denominator is 0 (no data isn't 0 %)
const count = z.number().int().nonnegative();
const ms = z.number().nonnegative().nullable();
const rate = z.number().min(0).max(1).nullable();

export const StepStatsSchema = z.object({
  step: z.string(),
  passes: count,
  avgMs: ms,
  p50Ms: ms,
  p95Ms: ms,
  maxMs: ms,
  tokens: count,
});
export type StepStats = z.infer<typeof StepStatsSchema>;

export const StatsSchema = z.object({
  days: z.number().int().positive().nullable(),
  generatedAt: z.string(),

  jobs: z.object({
    total: count,
    completed: count,
    failed: count,
    inProgress: count,
    oldestInProgressAt: z.string().nullable(),
  }),

  cache: z.object({
    exactHits: count,
    semanticHits: count,
    misses: count,
    bypassed: count,
    skipped: count,
    // jobs from before cache tracking
    untracked: count,
    // hits / (hits + misses): only submissions that looked
    hitRate: rate,
  }),

  tokens: z.object({
    prompt: count,
    completion: count,
    // includes failed jobs
    spent: count,
    // estimated from what the hits' source jobs spent
    saved: count,
    savedShare: rate,
  }),

  failures: z.object({
    // cache hits can't fail, so only jobs that ran the agents count
    finishedRuns: count,
    failed: count,
    rate,
    reasons: z.array(z.object({ reason: z.string(), count })),
  }),

  latency: z.object({
    queueP50Ms: ms,
    runAnswerP50Ms: ms,
    runAnswerP95Ms: ms,
    cacheAnswerP50Ms: ms,
  }),

  steps: z.array(StepStatsSchema),
});
export type Stats = z.infer<typeof StatsSchema>;
