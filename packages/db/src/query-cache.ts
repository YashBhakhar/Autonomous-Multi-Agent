import { and, cosineDistance, gt, isNull, eq, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { queryCache } from "./schema/cache.js";

export interface SimilarQuery {
  jobId: string;
  queryText: string;
  similarity: number;
}

export interface FindSimilarOptions {
  embedding: number[];
  model: string;
  // null only matches rows with no URL
  urlKey: string | null;
  limit?: number;
}

// `expires_at > now()` also skips pending rows (NULL > now() is not true)
export async function findSimilarQueries(
  db: Database,
  { embedding, model, urlKey, limit = 5 }: FindSimilarOptions,
): Promise<SimilarQuery[]> {
  const distance = cosineDistance(queryCache.queryEmbedding, embedding);
  return db.transaction(async (tx) => {
    // without iterative scan HNSW returns ~40 rows and then filters, so expired or
    // other-URL rows near the top could hide a valid match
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
