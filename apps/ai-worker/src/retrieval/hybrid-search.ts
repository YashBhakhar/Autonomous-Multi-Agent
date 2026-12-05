import type { Embedder } from "@repo/ai-core";
import type { Database } from "@repo/db";
import { SEARCH_DEFAULTS, checkK, checkQuery } from "./common.js";
import type { ChunkHit, SearchOptions } from "./common.js";
import { searchByKeyword } from "./keyword-search.js";
import type { KeywordMode } from "./keyword-search.js";
import { reciprocalRankFusion } from "./rrf.js";
import { searchByEmbedding } from "./vector-search.js";

export interface HybridHit extends ChunkHit {
  score: number;
  // 1-based rank in each list, null if that side didn't return it
  vectorRank: number | null;
  keywordRank: number | null;
  distance: number | null;
}

export interface HybridSearchOptions extends SearchOptions {
  // per-side depth before fusing; a chunk at #8 in both lists can beat #1 in only one
  candidates?: number;
  keywordMode?: KeywordMode;
}

export const HYBRID_DEFAULTS = { candidates: 20 } as const;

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

function pickChunk(h: ChunkHit): ChunkHit {
  const { chunkId, sourceId, chunkIndex, headingPath, content, tokenCount, url, title } = h;
  return { chunkId, sourceId, chunkIndex, headingPath, content, tokenCount, url, title };
}
