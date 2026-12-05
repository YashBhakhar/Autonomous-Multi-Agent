import type { DynamicModule, OnApplicationShutdown } from "@nestjs/common";
import { Global, Inject, Logger, Module } from "@nestjs/common";
import { Redis } from "ioredis";
import { REDIS } from "./redis.tokens.js";
import { RedisSubscriber } from "./redis-subscriber.js";

export { REDIS } from "./redis.tokens.js";

// bullmq 6 under native ESM needs a client instance, not options, and never closes a
// client it was given, so this module owns and closes it.
@Global()
@Module({})
export class RedisModule implements OnApplicationShutdown {
  private readonly logger = new Logger(RedisModule.name);

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  static forRoot(redisUrl: string): DynamicModule {
    return {
      module: RedisModule,
      providers: [
        {
          provide: REDIS,
          useFactory: async (): Promise<Redis> => {
            const redis = new Redis(redisUrl, { connectionName: "api-gateway" });
            await redis.ping();
            return redis;
          },
        },
        RedisSubscriber,
      ],
      exports: [REDIS, RedisSubscriber],
    };
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    await this.redis.quit();
    this.logger.log(`Redis connection closed (${signal ?? "shutdown"})`);
  }
}
