import type { Database } from "@repo/db";
import { exactCacheRedisKey } from "@repo/shared-types";
import { Inject, Injectable, Logger } from "@nestjs/common";
import type { Redis } from "ioredis";
import { DB } from "../database/database.module.js";
import { REDIS } from "../redis/redis.tokens.js";
import { loadCachedReport } from "./cached-report.js";
import type { CacheHit } from "./cached-report.js";

/**
 * Phase 8.1: the READ side of the exact cache. (The worker WRITES entries,
 * after a job completes: see the worker's cache-writer.ts.)
 *
 * Redis holds only `cache:exact:<key>` → source job id, with a TTL. The
 * report itself stays in Postgres, its single source of truth: so a hit is
 * one Redis GET + one primary-key SELECT, a few milliseconds.
 *
 * FAILS OPEN: the cache is an optimisation. If Redis errors, or the entry
 * points at something unusable, the lookup is a MISS and the job simply runs.
 * A cache problem must never turn into a failed request.
 */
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
    // The key is a hash, not the query: logs never contain what users asked.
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
      // A STALE entry: the source job was deleted, its report no longer
      // fits, or its answer was expired early (the page changed, 8.3).
      // Remove it so the next lookup doesn't pay for this check again.
      this.logger.warn(`exact cache ${label}: entry points at an unusable job, removed`);
      await this.redis.del(redisKey).catch(() => undefined);
      return null;
    }

    this.logger.log(`exact cache HIT ${label} → job ${sourceJobId} (${ms()})`);
    return { kind: "exact", sourceJobId, ...cached };
  }
}
