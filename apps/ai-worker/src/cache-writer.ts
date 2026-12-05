import { logger } from "@repo/ai-core";
import type { Logger } from "@repo/ai-core";
import { jobs, queryCache, sources } from "@repo/db";
import type { Database } from "@repo/db";
import { cacheSkipReason, exactCacheRedisKey, normaliseUrl } from "@repo/shared-types";
import type { Report } from "@repo/shared-types";
import { and, eq, gt, isNull, ne, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

// write side of both result caches; the gateway reads them before queueing.
// nothing here throws: the job is already committed as completed

export interface CacheCandidate {
  jobId: string;
  /** null for jobs created before cache keys existed */
  cacheKey: string | null;
  report: Report;
  /** stored with demo markers; those runs are never cached */
  query: string;
  url: string | null;
  sourceId: string | null;
}

export type CacheResult = (candidate: CacheCandidate) => Promise<void>;

export interface CacheWriterDeps {
  redis: Pick<Redis, "set">;
  db?: Database;
  ttlSeconds: number;
  log?: Pick<Logger, "info" | "warn">;
}

export function createCacheWriter({
  redis,
  db,
  ttlSeconds,
  log: injected,
}: CacheWriterDeps): CacheResult {
  return async ({ jobId, cacheKey, report, query, url, sourceId }) => {
    const log = injected ?? logger();
    const contentHash = db && sourceId ? await safely(() => contentHashOf(db, sourceId)) : null;
    if (db && url && contentHash) await expireOtherVersions(db, normaliseUrl(url), contentHash);

    const skip = cacheSkipReason(report, query);
    if (skip !== null) {
      // the semantic row stays pending; the hourly sweep deletes it
      log.info({ reason: skip }, "cache: not written");
      return;
    }
    await writeExact();
    if (db) await activateSemantic(db);

    async function writeExact() {
      if (cacheKey === null) {
        log.info("exact cache: not written (no cache key: created before 8.1)");
        return;
      }
      try {
        // value and ttl in one command, so the key never exists without an expiry.
        await redis.set(exactCacheRedisKey(cacheKey), jobId, "EX", ttlSeconds);
        log.info({ cacheKey: cacheKey.slice(0, 12), ttlSeconds }, "exact cache: written");
      } catch (err) {
        log.warn({ err }, "exact cache: write failed, not cached");
      }
    }

    async function activateSemantic(database: Database) {
      try {
        await database.transaction(async (tx) => {
          // only a pending row, so a resumed or re-delivered job doesn't push the expiry out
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
          // a refresh of the same exact question replaces older rows, otherwise their
          // near-identical vectors would keep winning lookups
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
              // rows with no recorded hash count as another version too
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

async function contentHashOf(db: Database, sourceId: string): Promise<string | null> {
  const [row] = await db
    .select({ hash: sources.contentHash })
    .from(sources)
    .where(eq(sources.id, sourceId));
  return row?.hash ?? null;
}
