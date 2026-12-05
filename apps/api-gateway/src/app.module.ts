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

/**
 * The root module: the top of the module tree that NestFactory starts from.
 *
 * `forRoot(env)` makes it a DYNAMIC module: its configuration is built at
 * runtime from the validated env, instead of being fixed in the decorator.
 */
@Module({})
export class AppModule {
  static forRoot(env: GatewayEnv): DynamicModule {
    return {
      module: AppModule,
      imports: [
        // First, so every other module logs through it (11.3).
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
        // A GLOBAL pipe, registered through DI. It runs on every route
        // parameter that declares a `schema` (e.g. `@Body({ schema })`), and
        // passes all other parameters through untouched.
        // Zod 4 schemas implement the Standard Schema spec, so this built-in
        // pipe validates them directly, with no custom Zod pipe needed.
        { provide: APP_PIPE, useValue: new StandardSchemaValidationPipe() },
      ],
    };
  }
}
