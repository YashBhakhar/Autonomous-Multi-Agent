import { aiEnvShape } from "@repo/ai-core";
import { coreEnvSchema } from "@repo/config/env";
import { SEMANTIC_CACHE_DEFAULT_THRESHOLD } from "@repo/shared-types";
import { z } from "zod";

/**
 * Everything the gateway reads from the environment.
 * Core vars (DATABASE_URL, REDIS_URL, NODE_ENV), the AI settings (Phase 8.2:
 * the semantic cache embeds queries, so it needs GOOGLE_API_KEY and the
 * embedding model), plus gateway-only ones.
 */
export const gatewayEnvSchema = coreEnvSchema
  .extend({
    ...aiEnvShape,

    // --- Semantic cache (Phase 8.2) ---
    // Minimum cosine similarity for a hit (see SEMANTIC_CACHE_DEFAULT_THRESHOLD
    // for the measurements behind the default).
    SEMANTIC_CACHE_THRESHOLD: z.coerce
      .number()
      .min(0.5)
      .max(1)
      .default(SEMANTIC_CACHE_DEFAULT_THRESHOLD),
    // The embedding call happens INSIDE POST /jobs: past this, it is
    // abandoned and the lookup counts as a miss (the job just runs).
    SEMANTIC_CACHE_EMBED_TIMEOUT_MS: z.coerce.number().int().min(200).max(10_000).default(3_000),

    // Not plain `PORT`: the root .env is shared, and Next.js (web-client,
    // Phase 3.5) also reads PORT. Env values are strings, hence `coerce`.
    GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    // The ONE browser origin allowed to call the gateway cross-origin (the
    // web-client's EventSource). Never "*" once cookies/auth are involved.
    CORS_ORIGIN: z.url().default("http://localhost:3000"),

    // --- API rate limit on POST /jobs (Phase 4.4) ---
    // At most JOBS_RATE_LIMIT new jobs per JOBS_RATE_WINDOW_MS per client IP.
    // Request JOBS_RATE_LIMIT+1 gets 429 + Retry-After. This protects the queue
    // (and later the LLM budget) from one client. The worker's limiter (4.3) is
    // a different thing: it paces the WHOLE queue's processing.
    JOBS_RATE_LIMIT: z.coerce.number().int().min(1).default(5),
    JOBS_RATE_WINDOW_MS: z.coerce.number().int().min(1_000).default(60_000),

    // --- Bull Board at /admin/queues (Phase 4.5) ---
    // HTTP Basic auth for the dashboard. It can retry and delete jobs, so it
    // must never be public. Optional in development (a warning is logged when
    // unset); required in production (see the refinement below).
    ADMIN_USER: z.string().min(1).optional(),
    ADMIN_PASSWORD: z.string().min(12, "use at least 12 characters").optional(),
  })
  .refine((env) => (env.ADMIN_USER === undefined) === (env.ADMIN_PASSWORD === undefined), {
    message: "set both ADMIN_USER and ADMIN_PASSWORD, or neither",
    path: ["ADMIN_PASSWORD"],
  })
  .refine((env) => env.NODE_ENV !== "production" || env.ADMIN_PASSWORD !== undefined, {
    message: "required in production: /admin/queues can retry and delete jobs",
    path: ["ADMIN_PASSWORD"],
  });

export type GatewayEnv = z.infer<typeof gatewayEnvSchema>;
