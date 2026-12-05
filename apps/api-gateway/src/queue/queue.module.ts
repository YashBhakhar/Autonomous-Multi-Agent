import { MAINTENANCE_QUEUE, RESEARCH_JOB_OPTIONS, RESEARCH_QUEUE } from "@repo/shared-types";
import { BullModule } from "@nestjs/bullmq";
import { Module } from "@nestjs/common";
import type { Redis } from "ioredis";
import { REDIS } from "../redis/redis.module.js";

// producer only; the ai-worker consumes these
const bullModules = [
  BullModule.forRootAsync({
    inject: [REDIS],
    useFactory: (redis: Redis) => ({ connection: redis }),
  }),
  BullModule.registerQueue({
    name: RESEARCH_QUEUE,
    // retry policy is stored per job at add() time, so changes only affect new jobs
    defaultJobOptions: RESEARCH_JOB_OPTIONS,
  }),
  // never added to here; registered only so bull board can show it
  BullModule.registerQueue({ name: MAINTENANCE_QUEUE }),
];

@Module({
  imports: bullModules,
  exports: bullModules,
})
export class QueueModule {}
