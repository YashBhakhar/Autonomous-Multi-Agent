import { Module } from "@nestjs/common";
import { StatsController } from "./stats.controller.js";
import { StatsService } from "./stats.service.js";

/** Phase 9.4: read-only numbers for the /stats page. Uses the @Global() DB. */
@Module({
  controllers: [StatsController],
  providers: [StatsService],
})
export class StatsModule {}
