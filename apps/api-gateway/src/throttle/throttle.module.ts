import type { DynamicModule } from "@nestjs/common";
import { Module } from "@nestjs/common";
import { ThrottlerModule } from "@nestjs/throttler";
import type { Redis } from "ioredis";
import type { GatewayEnv } from "../env.js";
import { REDIS } from "../redis/redis.tokens.js";
import { RedisThrottlerStorage } from "./redis-throttler.storage.js";

// limits only apply where ThrottlerGuard is used (just POST /jobs)
@Module({})
export class ThrottleModule {
  static forRoot(env: GatewayEnv): DynamicModule {
    return {
      module: ThrottleModule,
      imports: [
        ThrottlerModule.forRootAsync({
          inject: [REDIS],
          useFactory: (redis: Redis) => ({
            throttlers: [
              {
                // left unnamed so headers are plain Retry-After / X-RateLimit-*
                limit: env.JOBS_RATE_LIMIT,
                ttl: env.JOBS_RATE_WINDOW_MS,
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
