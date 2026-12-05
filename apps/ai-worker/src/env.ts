import { aiEnvShape } from "@repo/ai-core";
import { coreEnvSchema } from "@repo/config/env";
import { CACHE_DEFAULT_TTL_SECONDS } from "@repo/shared-types";
import { z } from "zod";

export const workerEnvSchema = coreEnvSchema.extend({
  ...aiEnvShape,

  // chance (0..1) that each fake step throws, to exercise retries
  FAKE_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0),

  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(3),
  // counted in redis, so the limit is shared by every worker on the queue
  WORKER_RATE_MAX: z.coerce.number().int().min(1).default(5),
  WORKER_RATE_DURATION_MS: z.coerce.number().int().min(1_000).default(30_000),

  CACHE_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(604_800)
    .default(CACHE_DEFAULT_TTL_SECONDS),
  MAINTENANCE_EVERY_MS: z.coerce.number().int().min(60_000).default(3_600_000),
});

export type WorkerEnv = z.infer<typeof workerEnvSchema>;
