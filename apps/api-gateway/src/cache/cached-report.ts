import { jobs, queryCache } from "@repo/db";
import type { Database } from "@repo/db";
import { ReportSchema } from "@repo/shared-types";
import type { Report } from "@repo/shared-types";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

/** A cache hit, exact or semantic: the job that did the work and its report. */
export interface CacheHit {
  kind: "exact" | "semantic";
  sourceJobId: string;
  report: Report;
  /** What the source job spent: what this hit does NOT spend (8.3). */
  tokensSaved: number;
  /** Semantic only: cosine similarity, and the earlier question that matched. */
  similarity?: number;
  matchedQuery?: string;
}

/**
 * The report a cache entry points at, and the tokens it cost, or null if it
 * can't be served:
 *  - the id is not a uuid (Redis is a process boundary);
 *  - the job is gone or not completed;
 *  - its report no longer fits TODAY's ReportSchema (the shape changed since
 *    it was stored: serve a fresh run, not a broken page);
 *  - 8.3: its semantic-cache row was EXPIRED EARLY: the page it was built
 *    from changed, or a refresh replaced it (see the worker's
 *    cache-writer.ts). The row is the one record of "is this answer still
 *    good", so the exact cache obeys it too. No row (a job from before 8.2,
 *    or the embedder was off) = nothing says otherwise: served.
 * Shared by both caches, so they apply exactly the same rules.
 */
export async function loadCachedReport(
  db: Database,
  jobId: string,
): Promise<{ report: Report; tokensSaved: number } | null> {
  if (!z.uuid().safeParse(jobId).success) return null;
  const [source] = await db
    .select({
      result: jobs.result,
      tokens: sql<number>`${jobs.promptTokens} + ${jobs.completionTokens}`,
      expired: sql<boolean>`${queryCache.expiresAt} <= now()`,
    })
    .from(jobs)
    .leftJoin(queryCache, eq(queryCache.jobId, jobs.id))
    .where(and(eq(jobs.id, jobId), eq(jobs.status, "completed")))
    .limit(1);
  if (!source || source.expired === true) return null;
  const report = ReportSchema.safeParse(source.result);
  return report.success ? { report: report.data, tokensSaved: Number(source.tokens) } : null;
}
