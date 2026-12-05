import { aiEnvShape } from "@repo/ai-core";
import { coreEnvSchema } from "@repo/config/env";
import { CACHE_DEFAULT_TTL_SECONDS } from "@repo/shared-types";
import { z } from "zod";

/**
 * Everything the worker reads from the environment.
 * Core vars (DATABASE_URL, REDIS_URL, NODE_ENV), the AI provider settings
 * from @repo/ai-core (LLM_PROVIDER, keys, models...), plus worker-only ones.
 */
export const workerEnvSchema = coreEnvSchema.extend({
  ...aiEnvShape,

  // Chance (0..1) that each FAKE step throws, to exercise retries (Phase 4.1).
  // 0 = never (the default, so normal dev isn't flaky), 1 = every attempt fails.
  // Goes away with the fake steps in Phase 7.
  FAKE_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0),

  // --- Throughput (Phase 4.3) ---
  // How many jobs ONE worker process runs at the same time. Jobs here mostly
  // wait on I/O (DB, Redis, later LLM APIs), so >1 is cheap in a single Node process.
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(3),
  // Rate limit: at most WORKER_RATE_MAX job STARTS per WORKER_RATE_DURATION_MS,
  // counted in Redis, so the limit applies to ALL workers on the queue together.
  // The default (5 per 30s) is a placeholder: Phase 7 sets it from the LLM
  // provider's real requests-per-minute quota.
  WORKER_RATE_MAX: z.coerce.number().int().min(1).default(5),
  WORKER_RATE_DURATION_MS: z.coerce.number().int().min(1_000).default(30_000),

  // --- Result caches (Phase 8) ---
  // How long a completed report answers identical (exact, 8.1) and similar
  // (semantic, 8.2) requests. The worker sets it when it WRITES the entries.
  // Longer = more hits, but a staler answer (a changed page, a newer model).
  // 24 h by default; at most 7 days.
  CACHE_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(604_800)
    .default(CACHE_DEFAULT_TTL_SECONDS),
  // How often the maintenance sweep runs (expired semantic-cache rows, stale
  // LangGraph checkpoints). A BullMQ job scheduler; hourly by default.
  MAINTENANCE_EVERY_MS: z.coerce.number().int().min(60_000).default(3_600_000),
});

export type WorkerEnv = z.infer<typeof workerEnvSchema>;
