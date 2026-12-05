import { jobs, queryCache } from "@repo/db";
import type { Database } from "@repo/db";
import { ReportSchema } from "@repo/shared-types";
import type { Report } from "@repo/shared-types";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

export interface CacheHit {
  kind: "exact" | "semantic";
  sourceJobId: string;
  report: Report;
  tokensSaved: number;
  similarity?: number;
  matchedQuery?: string;
}

// used by both caches. a query_cache row expired early (page changed or refreshed)
// blocks the exact cache too; no row at all means nothing says it's stale.
export async function loadCachedReport(
  db: Database,
  jobId: string,
): Promise<{ report: Report; tokensSaved: number } | null> {
  // the id comes from redis, so don't trust it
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
  // reports stored under an older schema are treated as a miss
  const report = ReportSchema.safeParse(source.result);
  return report.success ? { report: report.data, tokensSaved: Number(source.tokens) } : null;
}
