import { z } from "zod";

// The contract between the producer (api-gateway) and the consumer (ai-worker).
// Both import it from here, so the queue name and payload can't drift apart.

/** BullMQ queue name. Redis keys become `bull:research:*`. */
export const RESEARCH_QUEUE = "research";

/**
 * Name of the CUSTOM backoff strategy for research jobs (Phase 5.5). The
 * producer (gateway) puts `backoff: { type: PROVIDER_AWARE_BACKOFF, delay }`
 * on each job; the worker implements it (`settings.backoffStrategy`), because
 * only the worker sees the error, and so the provider's Retry-After.
 *
 * DEPLOY ORDER: a worker that doesn't know this strategy fails such jobs with
 * "Unknown backoff strategy". Ship the worker before the gateway.
 */
export const PROVIDER_AWARE_BACKOFF = "provider-aware";

/**
 * The retry policy of every research job. Set by the PRODUCER (the gateway's
 * QueueModule) and stored on each job in Redis; shared here so the gateway
 * and the `verify:errors` harness can't drift apart.
 */
export const RESEARCH_JOB_OPTIONS = {
  attempts: 3, // 1 try + 2 retries
  // Custom strategy implemented by the worker (Phase 5.5): exponential from
  // `delay` (2 s, then 4 s), but never sooner than the provider's Retry-After.
  backoff: { type: PROVIDER_AWARE_BACKOFF, delay: 2_000 },
} as const;

/** BullMQ job name (one queue can carry several kinds of job; we have one). */
export const RESEARCH_JOB = "research";

/**
 * Phase 8.2: housekeeping jobs (cache and checkpoint cleanup), on their own
 * queue so a slow sweep never waits behind research jobs (or the reverse).
 * The worker schedules them; the gateway only shows the queue in Bull Board.
 */
export const MAINTENANCE_QUEUE = "maintenance";

/**
 * What goes INTO Redis. Deliberately just the id: Postgres (`jobs` row) is the
 * source of truth for the query, url and status. The worker loads the row.
 * Small payloads keep Redis memory low and avoid stale copies of the data.
 */
export const ResearchJobDataSchema = z.object({
  jobId: z.uuid(),
});
export type ResearchJobData = z.infer<typeof ResearchJobDataSchema>;
