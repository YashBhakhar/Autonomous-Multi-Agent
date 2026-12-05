import { MAINTENANCE_QUEUE, RESEARCH_JOB_OPTIONS, RESEARCH_QUEUE } from "@repo/shared-types";
import { BullModule } from "@nestjs/bullmq";
import { Module } from "@nestjs/common";
import type { Redis } from "ioredis";
import { REDIS } from "../redis/redis.module.js";

/**
 * Registers the BullMQ queues this app PRODUCES to. It doesn't consume any:
 * the ai-worker (Phase 3.3) does that, in another process.
 *
 * Exports BullModule so any module that imports QueueModule can use
 * `@InjectQueue(RESEARCH_QUEUE)`.
 */
const bullModules = [
  // Shared config for every queue: use the client from RedisModule (global).
  BullModule.forRootAsync({
    inject: [REDIS],
    useFactory: (redis: Redis) => ({ connection: redis }),
  }),
  // Creates a `Queue` instance named "research" as a provider.
  BullModule.registerQueue({
    name: RESEARCH_QUEUE,
    // Applied to every `add()` on this queue. Retry policy is set by the
    // PRODUCER and stored on each job in Redis (job.opts), so changing it here
    // only affects jobs added afterwards.
    // 3 attempts, with Phase 5.5's provider-aware backoff (see RESEARCH_JOB_OPTIONS).
    defaultJobOptions: RESEARCH_JOB_OPTIONS,
  }),
  // Phase 8.2: the worker's housekeeping queue. The gateway never adds to it;
  // it's registered so Bull Board can show the hourly sweep and its results.
  BullModule.registerQueue({ name: MAINTENANCE_QUEUE }),
];

@Module({
  imports: bullModules,
  exports: bullModules,
})
export class QueueModule {}
