import { z } from "zod";

/*
 * Phase 9.4: `GET /stats?days=7`, the numbers behind the /stats page.
 * Everything is computed from Postgres (jobs + job_events) for the jobs
 * SUBMITTED in the window; `days: null` = all time.
 *
 * Rates are null when their denominator is 0 ("no data" is not "0 %").
 */

const count = z.number().int().nonnegative();
const ms = z.number().nonnegative().nullable();
const rate = z.number().min(0).max(1).nullable();

export const StepStatsSchema = z.object({
  step: z.string(),
  /** Completed passes (a revision is a second analyst pass). */
  passes: count,
  avgMs: ms,
  p50Ms: ms,
  p95Ms: ms,
  maxMs: ms,
  /** LLM tokens this step spent (llm_usage events), retries and repairs included. */
  tokens: count,
});
export type StepStats = z.infer<typeof StepStatsSchema>;

export const StatsSchema = z.object({
  /** The window: jobs submitted in the last `days` days, or all (null). */
  days: z.number().int().positive().nullable(),
  /** When the numbers were read (the database's clock). */
  generatedAt: z.string(),

  jobs: z.object({
    total: count,
    completed: count,
    failed: count,
    /** queued or running right now. */
    inProgress: count,
    /** created_at of the oldest one: a job open for hours is probably stuck. */
    oldestInProgressAt: z.string().nullable(),
  }),

  cache: z.object({
    exactHits: count,
    semanticHits: count,
    misses: count,
    /** "Skip the cache" was ticked: no lookup. */
    bypassed: count,
    /** Not cacheable (e.g. a [demo:…] run): no lookup. */
    skipped: count,
    /** Jobs from before cache tracking (8.3): unknown. */
    untracked: count,
    /** hits / (hits + misses): of the submissions that LOOKED, how many were answered. */
    hitRate: rate,
  }),

  tokens: z.object({
    prompt: count,
    completion: count,
    /** prompt + completion, failed jobs included: they cost tokens too. */
    spent: count,
    /** Estimated: what the cache hits' source jobs spent. */
    saved: count,
    /** saved / (spent + saved): the share of the work the cache did. */
    savedShare: rate,
  }),

  failures: z.object({
    /** Finished jobs that RAN the agents (cache hits can't fail, so they don't count). */
    finishedRuns: count,
    failed: count,
    /** failed / finishedRuns. */
    rate,
    /** The most common causes, by category ("LLM rate_limited 429", "Source not_found"…). */
    reasons: z.array(z.object({ reason: z.string(), count })),
  }),

  latency: z.object({
    /** Median wait between submitting and a worker starting. */
    queueP50Ms: ms,
    /** Submit → report, for jobs that ran the agents. */
    runAnswerP50Ms: ms,
    runAnswerP95Ms: ms,
    /** Submit → report, for cache hits. */
    cacheAnswerP50Ms: ms,
  }),

  /** One row per step name: researcher, analyst, critic (agent order). */
  steps: z.array(StepStatsSchema),
});
export type Stats = z.infer<typeof StatsSchema>;
