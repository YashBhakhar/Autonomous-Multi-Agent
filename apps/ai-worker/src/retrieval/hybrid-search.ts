import type { Embedder } from "@repo/ai-core";
import type { Database } from "@repo/db";
import { SEARCH_DEFAULTS, checkK, checkQuery } from "./common.js";
import type { ChunkHit, SearchOptions } from "./common.js";
import { searchByKeyword } from "./keyword-search.js";
import type { KeywordMode } from "./keyword-search.js";
import { reciprocalRankFusion } from "./rrf.js";
import { searchByEmbedding } from "./vector-search.js";

/*
 * Phase 6.5: hybrid search = vector search + keyword search, merged with RRF.
 *
 *   question ─┬─► vector top-N  (meaning: paraphrases, synonyms)  ─┐
 *             └─► keyword top-N (exact terms: names, acronyms)    ─┴─► RRF ─► top k
 *
 * Each side fetches N CANDIDATES (more than k): a chunk at #8 in both lists
 * can fuse above a chunk at #1 in one, but only if both lists went that deep.
 */

export interface HybridHit extends ChunkHit {
  /** RRF score: higher = better. */
  score: number;
  /** 1-based rank in each list, null if that search didn't return it. */
  vectorRank: number | null;
  keywordRank: number | null;
  /** Cosine distance, when the vector side returned this chunk. */
  distance: number | null;
}

export interface HybridSearchOptions extends SearchOptions {
  /** How deep each side searches before fusing (≥ k). */
  candidates?: number;
  /** How the keyword side matches words (see KeywordMode). Default "all". */
  keywordMode?: KeywordMode;
}

export const HYBRID_DEFAULTS = { candidates: 20 } as const;

/** One embedding call + two queries (run in parallel). */
export async function searchHybrid(
  db: Database,
  embedder: Embedder,
  query: string,
  options: HybridSearchOptions = {},
): Promise<HybridHit[]> {
  checkQuery(query);
  checkK(options.k); // before spending an API call
  const vector = await embedder.embedQuery(query);
  return searchHybridWithEmbedding(db, query, vector, embedder.model, options);
}

/** For a query vector you already have (one embedQueries call for many questions). */
export async function searchHybridWithEmbedding(
  db: Database,
  query: string,
  vector: number[],
  model: string,
  options: HybridSearchOptions = {},
): Promise<HybridHit[]> {
  checkQuery(query);
  const k = checkK(options.k ?? SEARCH_DEFAULTS.k);
  const candidates = checkK(Math.max(k, options.candidates ?? HYBRID_DEFAULTS.candidates));
  const side = { k: candidates, sourceIds: options.sourceIds };

  const [byVector, byKeyword] = await Promise.all([
    searchByEmbedding(db, vector, model, side),
    searchByKeyword(db, query, { ...side, mode: options.keywordMode }),
  ]);
  const distances = new Map(byVector.map((h) => [h.chunkId, h.distance]));

  return reciprocalRankFusion<ChunkHit>([byVector, byKeyword], (h) => h.chunkId)
    .slice(0, k)
    .map(({ item, score, ranks }) => ({
      ...pickChunk(item),
      score,
      vectorRank: ranks[0] ?? null,
      keywordRank: ranks[1] ?? null,
      distance: distances.get(item.chunkId) ?? null,
    }));
}

/** Drops the side-specific fields (distance / textRank) from whichever list the item came from. */
function pickChunk(h: ChunkHit): ChunkHit {
  const { chunkId, sourceId, chunkIndex, headingPath, content, tokenCount, url, title } = h;
  return { chunkId, sourceId, chunkIndex, headingPath, content, tokenCount, url, title };
}
