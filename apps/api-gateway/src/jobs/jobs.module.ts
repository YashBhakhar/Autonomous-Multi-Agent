import { Module } from "@nestjs/common";
import { QueueModule } from "../queue/queue.module.js";
import { JobStreamService } from "./job-stream.service.js";
import { JobsController } from "./jobs.controller.js";
import { JobsService } from "./jobs.service.js";

/**
 * A FEATURE module: groups everything about jobs. Nest instantiates the
 * controllers and providers listed here and wires them together.
 * The DB token needs no import, because DatabaseModule is @Global().
 * QueueModule IS imported: queues are a feature dependency, not global.
 */
@Module({
  imports: [QueueModule],
  controllers: [JobsController],
  // JobStreamService gets RedisSubscriber from the @Global() RedisModule, and
  // JobsService the cache services from the @Global() CacheModule.
  providers: [JobsService, JobStreamService],
})
export class JobsModule {}
