import { logger } from "@repo/ai-core";
import type { Logger } from "@repo/ai-core";
import { jobs, queryCache, sources } from "@repo/db";
import type { Database } from "@repo/db";
import { cacheSkipReason, exactCacheRedisKey, normaliseUrl } from "@repo/shared-types";
import type { Report } from "@repo/shared-types";
import { and, eq, gt, isNull, ne, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

/**
 * Phase 8: the WRITE side of both result caches. (The gateway READS them,
 * before queueing: see its cache/ folder.)
 *
 * When a job completes, the worker:
 *  1. (8.3) EXPIRES answers built from an OLDER VERSION of the page: if this
 *     job fetched a URL, active rows for that URL with another content hash
 *     are expired. Done whatever this report is like: seeing the current page
 *     is a fact either way. The gateway refuses those answers in BOTH caches
 *     (loadCachedReport checks the row).
 *  2. if the report may be repeated (cacheSkipReason):
 *     - EXACT (8.1): stores `cache:exact:<jobs.cache_key>` → job id in Redis;
 *     - SEMANTIC (8.2): ACTIVATES the pending `query_cache` row the gateway
 *       inserted with the job (expires_at = now() + TTL, with the page's
 *       content hash), and (8.3) expires OLDER active rows for the same exact
 *       question: a refresh replaces the old answer instead of competing with it.
 * Same TTL for both caches: one answer, one freshness promise.
 *
 * Nothing here throws: the job is already committed as completed. A failed
 * write only means a later request runs again.
 */

/** A finished job, as the cache needs it. */
export interface CacheCandidate {
  jobId: string;
  /** From jobs.cache_key (computed by the gateway). Null for jobs created before 8.1. */
  cacheKey: string | null;
  report: Report;
  /** The query as stored (demo markers included: those runs are never cached). */
  query: string;
  /** The job's URL, if any, and the source the Researcher ingested from it. */
  url: string | null;
  sourceId: string | null;
}

/** Updates the caches for a finished job. Never throws. */
export type CacheResult = (candidate: CacheCandidate) => Promise<void>;

export interface CacheWriterDeps {
  redis: Pick<Redis, "set">;
  /** Postgres, for the semantic rows. Omitted in unit tests of the exact half. */
  db?: Database;
  ttlSeconds: number;
  /** Default: the process logger (11.3). The job's jobId/traceId come from its log context. */
  log?: Pick<Logger, "info" | "warn">;
}

export function createCacheWriter({
  redis,
  db,
  ttlSeconds,
  log: injected,
}: CacheWriterDeps): CacheResult {
  return async ({ jobId, cacheKey, report, query, url, sourceId }) => {
    // Resolved per call, so it is the logger main.ts installed, not an earlier default.
    const log = injected ?? logger();
    const contentHash = db && sourceId ? await safely(() => contentHashOf(db, sourceId)) : null;
    if (db && url && contentHash) await expireOtherVersions(db, normaliseUrl(url), contentHash);

    const skip = cacheSkipReason(report, query);
    if (skip !== null) {
      // The semantic row stays PENDING: the hourly sweep deletes it.
      log.info({ reason: skip }, "cache: not written");
      return;
    }
    // Independent writes: one failing doesn't stop the other.
    await writeExact();
    if (db) await activateSemantic(db);

    async function writeExact() {
      if (cacheKey === null) {
        log.info("exact cache: not written (no cache key: created before 8.1)");
        return;
      }
      try {
        // SET ... EX: value and TTL in ONE command, so there is never a moment
        // when the key exists without an expiry. Overwrites an older entry for
        // the same key (a refresh, or two identical jobs at once): the newest
        // report wins, and its TTL starts again.
        await redis.set(exactCacheRedisKey(cacheKey), jobId, "EX", ttlSeconds);
        log.info({ cacheKey: cacheKey.slice(0, 12), ttlSeconds }, "exact cache: written");
      } catch (err) {
        log.warn({ err }, "exact cache: write failed, not cached");
      }
    }

    async function activateSemantic(database: Database) {
      try {
        await database.transaction(async (tx) => {
          // Only a PENDING row: activation happens once, and a resumed or
          // re-delivered job doesn't push the expiry further out.
          const activated = await tx
            .update(queryCache)
            .set({ expiresAt: sql`now() + make_interval(secs => ${ttlSeconds})`, contentHash })
            .where(and(eq(queryCache.jobId, jobId), isNull(queryCache.expiresAt)))
            .returning({ id: queryCache.id });
          if (activated.length === 0) {
            log.info(
              "semantic cache: no pending row (the gateway had no vector, or it was already active)",
            );
            return;
          }
          // 8.3: a newer answer to the SAME exact question replaces older
          // ones (a "skip the cache" refresh). Without this, the old row,
          // with an almost identical vector, would keep winning lookups.
          const superseded = cacheKey
            ? await tx
                .update(queryCache)
                .set({ expiresAt: sql`now()` })
                .from(jobs)
                .where(
                  and(
                    eq(queryCache.jobId, jobs.id),
                    eq(jobs.cacheKey, cacheKey),
                    ne(queryCache.jobId, jobId),
                    gt(queryCache.expiresAt, sql`now()`),
                  ),
                )
                .returning({ id: queryCache.id })
            : [];
          log.info({ ttlSeconds, replaced: superseded.length }, "semantic cache: activated");
        });
      } catch (err) {
        log.warn({ err }, "semantic cache: activation failed, not cached");
      }
    }

    async function expireOtherVersions(database: Database, urlKey: string, hash: string) {
      const expired = await safely(() =>
        database
          .update(queryCache)
          .set({ expiresAt: sql`now()` })
          .where(
            and(
              eq(queryCache.urlKey, urlKey),
              // IS DISTINCT FROM: a row with NO recorded hash (backfilled)
              // counts as another version too. Conservative: a false miss.
              sql`${queryCache.contentHash} IS DISTINCT FROM ${hash}`,
              gt(queryCache.expiresAt, sql`now()`),
              ne(queryCache.jobId, jobId),
            ),
          )
          .returning({ id: queryCache.id }),
      );
      if (expired?.length) {
        log.info(
          { contentHash: hash.slice(0, 12), expired: expired.length },
          "cache: the page changed, expired answers built from an older version",
        );
      }
    }

    async function safely<T>(fn: () => Promise<T>): Promise<T | null> {
      try {
        return await fn();
      } catch (err) {
        log.warn({ err }, "cache: lookup failed");
        return null;
      }
    }
  };
}

/** sha256 of the page text the Researcher ingested (6.1/6.3). */
async function contentHashOf(db: Database, sourceId: string): Promise<string | null> {
  const [row] = await db
    .select({ hash: sources.contentHash })
    .from(sources)
    .where(eq(sources.id, sourceId));
  return row?.hash ?? null;
}
