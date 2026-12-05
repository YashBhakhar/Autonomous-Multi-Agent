import type { Database } from "@repo/db";
import { exactCacheRedisKey } from "@repo/shared-types";
import { Inject, Injectable, Logger } from "@nestjs/common";
import type { Redis } from "ioredis";
import { DB } from "../database/database.module.js";
import { REDIS } from "../redis/redis.tokens.js";
import { loadCachedReport } from "./cached-report.js";
import type { CacheHit } from "./cached-report.js";

// fails open: any cache error is a miss, never a failed request
@Injectable()
export class ExactCacheService {
  private readonly logger = new Logger(ExactCacheService.name);

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(DB) private readonly db: Database,
  ) {}

  async lookup(cacheKey: string): Promise<CacheHit | null> {
    const startedAt = performance.now();
    const redisKey = exactCacheRedisKey(cacheKey);
    // log the hash, never the user's query
    const label = `${cacheKey.slice(0, 12)}…`;
    const ms = () => `${(performance.now() - startedAt).toFixed(1)} ms`;

    let sourceJobId: string | null;
    try {
      sourceJobId = await this.redis.get(redisKey);
    } catch (err) {
      this.logger.warn(`exact cache ${label}: Redis error, treated as a miss: ${String(err)}`);
      return null;
    }
    if (sourceJobId === null) {
      this.logger.log(`exact cache MISS ${label} (${ms()})`);
      return null;
    }

    const cached = await loadCachedReport(this.db, sourceJobId);
    if (!cached) {
      this.logger.warn(`exact cache ${label}: entry points at an unusable job, removed`);
      await this.redis.del(redisKey).catch(() => undefined);
      return null;
    }

    this.logger.log(`exact cache HIT ${label} → job ${sourceJobId} (${ms()})`);
    return { kind: "exact", sourceJobId, ...cached };
  }
}
