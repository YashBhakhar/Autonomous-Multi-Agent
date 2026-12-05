import { Module } from "@nestjs/common";
import { QueueModule } from "../queue/queue.module.js";
import { JobStreamService } from "./job-stream.service.js";
import { JobsController } from "./jobs.controller.js";
import { JobsService } from "./jobs.service.js";

@Module({
  imports: [QueueModule],
  controllers: [JobsController],
  providers: [JobsService, JobStreamService],
})
export class JobsModule {}
