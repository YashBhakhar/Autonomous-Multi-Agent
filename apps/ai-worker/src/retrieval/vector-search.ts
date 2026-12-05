import type { Embedder } from "@repo/ai-core";
import { chunks, sources } from "@repo/db";
import type { Database } from "@repo/db";
import { and, cosineDistance, eq, sql } from "drizzle-orm";
import { checkK, checkQuery, hitColumns, sourceFilter } from "./common.js";
import type { ChunkHit, SearchOptions } from "./common.js";

export interface VectorHit extends ChunkHit {
  distance: number;
}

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
    // hnsw grabs ~40 rows (ef_search) before the WHERE runs, so a filtered search can silently return < k;
    // iterative scan keeps going until k rows pass, strict_order keeps exact distance order
    await tx.execute(sql`SET LOCAL hnsw.iterative_scan = strict_order`);

    const rows = await tx
      .select({ ...hitColumns, distance: sql<number>`${distance}` })
      .from(chunks)
      .innerJoin(sources, eq(sources.id, chunks.sourceId))
      .where(
        and(
          // vectors from another model aren't comparable
          eq(chunks.embeddingModel, model),
          sourceFilter(options.sourceIds),
        ),
      )
      // must stay ORDER BY <=> LIMIT k for the hnsw index (vector_cosine_ops) to be used
      .orderBy(distance)
      .limit(k);
    return rows.map((r) => ({ ...r, distance: Number(r.distance) }));
  });
}
