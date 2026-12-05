import type { Stats } from "@repo/shared-types";
import { Controller, Get, Query } from "@nestjs/common";
import { StatsQuerySchema } from "./stats.js";
import type { StatsQuery } from "./stats.js";
import { StatsService } from "./stats.service.js";

@Controller("stats")
export class StatsController {
  constructor(private readonly stats: StatsService) {}

  /**
   * GET /stats?days=7 → cache hit rate, tokens spent vs saved, latency per
   * step, failure rate (Phase 9.4), for the jobs submitted in the last
   * `days` days. No `days` = all time. `days=0` or `days=abc` → 400.
   */
  @Get()
  get(@Query({ schema: StatsQuerySchema }) { days }: StatsQuery): Promise<Stats> {
    return this.stats.get(days ?? null);
  }
}
