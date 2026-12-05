import type { Embedder } from "@repo/ai-core";
import { chunks, sources } from "@repo/db";
import type { Database } from "@repo/db";
import { and, cosineDistance, eq, sql } from "drizzle-orm";
import { checkK, checkQuery, hitColumns, sourceFilter } from "./common.js";
import type { ChunkHit, SearchOptions } from "./common.js";

/*
 * Phase 6.4: semantic search. Embed the question, then return the k chunks
 * whose vectors point in the most similar direction.
 *
 * COSINE DISTANCE (pgvector's `<=>`) = 1 − cos(angle between the vectors):
 *   0    same direction  (same meaning)
 *   1    at right angles (unrelated)
 *   2    opposite
 * It ignores vector LENGTH, only direction counts. Real scores for related
 * text are rarely below ~0.3 or above ~0.8: what matters is the ORDER, not
 * the absolute number (a "good" distance differs per model).
 *
 * ORDER BY embedding <=> $query LIMIT k is the exact shape the HNSW index
 * (chunks_embedding_hnsw_idx, built with vector_cosine_ops) can serve. With
 * a different operator (<-> or <#>) the index is ignored and every row is scanned.
 */

export interface VectorHit extends ChunkHit {
  /** Cosine distance: lower = closer. */
  distance: number;
}

/** Question → its k nearest chunks. One embedding call. */
export async function searchByVector(
  db: Database,
  embedder: Embedder,
  query: string,
  options: SearchOptions = {},
): Promise<VectorHit[]> {
  checkQuery(query);
  checkK(options.k); // before spending an API call
  const vector = await embedder.embedQuery(query);
  return searchByEmbedding(db, vector, embedder.model, options);
}

/**
 * The database half, for a vector you already have (e.g. from embedQueries,
 * when an eval embeds 10 questions in one call).
 */
export async function searchByEmbedding(
  db: Database,
  vector: number[],
  model: string,
  options: SearchOptions = {},
): Promise<VectorHit[]> {
  const k = checkK(options.k);
  if (options.sourceIds?.length === 0) return []; // "none of the sources", not "all"
  const distance = cosineDistance(chunks.embedding, vector);

  return db.transaction(async (tx) => {
    // HNSW + WHERE: the index finds ~40 nearest rows (hnsw.ef_search), THEN
    // the filter runs. If most of them belong to other sources, you get
    // fewer than k hits, silently. pgvector 0.8's iterative scan keeps
    // searching until k rows pass the filter; strict_order keeps the exact
    // distance order. SET LOCAL lasts until this transaction ends.
    await tx.execute(sql`SET LOCAL hnsw.iterative_scan = strict_order`);

    const rows = await tx
      .select({ ...hitColumns, distance: sql<number>`${distance}` })
      .from(chunks)
      .innerJoin(sources, eq(sources.id, chunks.sourceId))
      .where(
        and(
          // Vectors from another model live in a different "space": comparing
          // them returns numbers, but meaningless ones.
          eq(chunks.embeddingModel, model),
          sourceFilter(options.sourceIds),
        ),
      )
      .orderBy(distance)
      .limit(k);
    return rows.map((r) => ({ ...r, distance: Number(r.distance) }));
  });
}
