import type { Stats } from "@repo/shared-types";
import { Controller, Get, Query } from "@nestjs/common";
import { StatsQuerySchema } from "./stats.js";
import type { StatsQuery } from "./stats.js";
import { StatsService } from "./stats.service.js";

@Controller("stats")
export class StatsController {
  constructor(private readonly stats: StatsService) {}

  @Get()
  get(@Query({ schema: StatsQuerySchema }) { days }: StatsQuery): Promise<Stats> {
    return this.stats.get(days ?? null);
  }
}
