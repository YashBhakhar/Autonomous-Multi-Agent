import { and, cosineDistance, gt, isNull, eq, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { queryCache } from "./schema/cache.js";

/** One semantic-cache candidate: an earlier question and how close it is. */
export interface SimilarQuery {
  jobId: string;
  queryText: string;
  /** Cosine SIMILARITY = 1 − cosine distance: 1 = same direction, 0 = unrelated. */
  similarity: number;
}

export interface FindSimilarOptions {
  embedding: number[];
  /** Only rows embedded by the same model are comparable. */
  model: string;
  /** Normalised URL, or null: only rows for the same URL (or both none) match. */
  urlKey: string | null;
  /** How many nearest rows to return (the caller applies threshold + guards). */
  limit?: number;
}

/**
 * Phase 8.2: the nearest ACTIVE semantic-cache rows to a query vector, closest
 * first. The SQL is the blueprint's, plus the filters correctness needs:
 *
 *   SELECT job_id, 1 - (query_embedding <=> $1) AS similarity
 *   FROM query_cache
 *   WHERE expires_at > now() AND embedding_model = $2 AND url_key IS NOT DISTINCT FROM $3
 *   ORDER BY query_embedding <=> $1 LIMIT n
 *
 * `expires_at > now()` also skips PENDING rows (NULL > now() is NULL, not
 * true). Shared by the gateway and `pnpm cache:probe`, so the probe shows
 * exactly what a submission would get.
 */
export async function findSimilarQueries(
  db: Database,
  { embedding, model, urlKey, limit = 5 }: FindSimilarOptions,
): Promise<SimilarQuery[]> {
  const distance = cosineDistance(queryCache.queryEmbedding, embedding);
  return db.transaction(async (tx) => {
    // HNSW + WHERE: without iterative scan, the index returns ~40 nearest
    // rows and THEN filters them, so expired/pending/other-URL rows near the
    // top could hide a valid match (see vector-search.ts, 6.4).
    await tx.execute(sql`SET LOCAL hnsw.iterative_scan = strict_order`);
    const rows = await tx
      .select({
        jobId: queryCache.jobId,
        queryText: queryCache.queryText,
        similarity: sql<number>`1 - (${distance})`,
      })
      .from(queryCache)
      .where(
        and(
          gt(queryCache.expiresAt, sql`now()`),
          eq(queryCache.embeddingModel, model),
          urlKey === null ? isNull(queryCache.urlKey) : eq(queryCache.urlKey, urlKey),
        ),
      )
      .orderBy(distance)
      .limit(limit);
    return rows.map((r) => ({ ...r, similarity: Number(r.similarity) }));
  });
}
