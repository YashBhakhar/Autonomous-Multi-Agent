import type { DynamicModule, OnApplicationShutdown } from "@nestjs/common";
import { Global, Inject, Logger, Module } from "@nestjs/common";
import { Redis } from "ioredis";
import { REDIS } from "./redis.tokens.js";
import { RedisSubscriber } from "./redis-subscriber.js";

export { REDIS } from "./redis.tokens.js";

/**
 * Owns this process's main Redis connection (queue producer now, exact cache
 * in Phase 8).
 *
 * Why we create the client ourselves instead of giving BullMQ a URL: in a
 * native-ESM app, BullMQ 6 can't load ioredis from plain options, so it must
 * be given a client instance. BullMQ then treats that client as caller-owned
 * and never closes it, so this module closes it on shutdown.
 */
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
            // Fail fast at startup if WSL Redis isn't running, same idea as the
            // Postgres ping in DatabaseModule.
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
    await this.redis.quit(); // QUIT lets pending commands finish first
    this.logger.log(`Redis connection closed (${signal ?? "shutdown"})`);
  }
}
