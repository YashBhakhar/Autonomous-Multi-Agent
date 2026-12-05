import type { DynamicModule } from "@nestjs/common";
import { Module } from "@nestjs/common";
import { ThrottlerModule } from "@nestjs/throttler";
import type { Redis } from "ioredis";
import type { GatewayEnv } from "../env.js";
import { REDIS } from "../redis/redis.tokens.js";
import { RedisThrottlerStorage } from "./redis-throttler.storage.js";

/**
 * Configures @nestjs/throttler for the whole app. ThrottlerModule is
 * @Global(), so any controller can use `@UseGuards(ThrottlerGuard)`.
 *
 * Configuring it does NOT limit anything yet. Limits apply only where the
 * ThrottlerGuard runs. Here that's POST /jobs only (see JobsController): reads
 * and the SSE stream are cheap, and the UI makes many of them.
 */
@Module({})
export class ThrottleModule {
  static forRoot(env: GatewayEnv): DynamicModule {
    return {
      module: ThrottleModule,
      imports: [
        ThrottlerModule.forRootAsync({
          // REDIS comes from the @Global() RedisModule.
          inject: [REDIS],
          useFactory: (redis: Redis) => ({
            throttlers: [
              {
                // Unnamed = "default", so the headers are plain Retry-After,
                // X-RateLimit-Limit, -Remaining and -Reset.
                limit: env.JOBS_RATE_LIMIT,
                ttl: env.JOBS_RATE_WINDOW_MS,
                // blockDuration defaults to ttl: request limit+1 starts a block
                // as long as the window, and Retry-After counts it down.
              },
            ],
            storage: new RedisThrottlerStorage(redis),
            errorMessage: `Too many jobs: at most ${env.JOBS_RATE_LIMIT} per ${env.JOBS_RATE_WINDOW_MS / 1000}s. See Retry-After.`,
          }),
        }),
      ],
    };
  }
}
