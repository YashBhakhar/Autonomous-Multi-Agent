import { aiEnvShape } from "@repo/ai-core";
import { coreEnvSchema } from "@repo/config/env";
import { SEMANTIC_CACHE_DEFAULT_THRESHOLD } from "@repo/shared-types";
import { z } from "zod";

export const gatewayEnvSchema = coreEnvSchema
  .extend({
    ...aiEnvShape,

    SEMANTIC_CACHE_THRESHOLD: z.coerce
      .number()
      .min(0.5)
      .max(1)
      .default(SEMANTIC_CACHE_DEFAULT_THRESHOLD),
    // the embed call blocks POST /jobs; on timeout it's just a miss
    SEMANTIC_CACHE_EMBED_TIMEOUT_MS: z.coerce.number().int().min(200).max(10_000).default(3_000),

    // not PORT: the root .env is shared and next.js reads PORT too
    GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    // single origin for the web-client's EventSource; never "*"
    CORS_ORIGIN: z.url().default("http://localhost:3000"),

    // per-IP limit on POST /jobs (separate from the worker's queue-wide limiter)
    JOBS_RATE_LIMIT: z.coerce.number().int().min(1).default(5),
    JOBS_RATE_WINDOW_MS: z.coerce.number().int().min(1_000).default(60_000),

    // basic auth for bull board, which can retry/delete jobs; required in production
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
