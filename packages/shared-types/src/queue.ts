import { z } from "zod";

export const RESEARCH_QUEUE = "research";

// the worker implements this strategy, so deploy the worker before the gateway
export const PROVIDER_AWARE_BACKOFF = "provider-aware";

export const RESEARCH_JOB_OPTIONS = {
  attempts: 3, // 1 try + 2 retries
  // exponential from delay (2 s, 4 s) but never sooner than the provider's Retry-After
  backoff: { type: PROVIDER_AWARE_BACKOFF, delay: 2_000 },
} as const;

export const RESEARCH_JOB = "research";

// separate queue so a slow sweep never waits behind research jobs
export const MAINTENANCE_QUEUE = "maintenance";

// just the id: the jobs row in Postgres is the source of truth
export const ResearchJobDataSchema = z.object({
  jobId: z.uuid(),
});
export type ResearchJobData = z.infer<typeof ResearchJobDataSchema>;
