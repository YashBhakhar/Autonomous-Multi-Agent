import { StandardSchemaValidationPipe } from "@nestjs/common";
import type { DynamicModule } from "@nestjs/common";
import { Module } from "@nestjs/common";
import { APP_PIPE } from "@nestjs/core";
import { AdminModule } from "./admin/admin.module.js";
import { CacheModule } from "./cache/cache.module.js";
import { DatabaseModule } from "./database/database.module.js";
import type { GatewayEnv } from "./env.js";
import { JobsModule } from "./jobs/jobs.module.js";
import { loggingModule } from "./logging/logging.module.js";
import { RedisModule } from "./redis/redis.module.js";
import { StatsModule } from "./stats/stats.module.js";
import { ThrottleModule } from "./throttle/throttle.module.js";

@Module({})
export class AppModule {
  static forRoot(env: GatewayEnv): DynamicModule {
    return {
      module: AppModule,
      imports: [
        // keep first so every other module logs through pino
        loggingModule(env),
        DatabaseModule.forRoot(env.DATABASE_URL),
        RedisModule.forRoot(env.REDIS_URL),
        CacheModule.forRoot(env),
        ThrottleModule.forRoot(env),
        JobsModule,
        StatsModule,
        AdminModule.forRoot(env),
      ],
      providers: [
        // validates params that declare a `schema`; zod 4 implements standard schema
        { provide: APP_PIPE, useValue: new StandardSchemaValidationPipe() },
      ],
    };
  }
}
