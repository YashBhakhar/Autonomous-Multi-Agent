import { chunks, sources } from "@repo/db";
import { inArray } from "drizzle-orm";

export interface ChunkHit {
  chunkId: number;
  sourceId: string;
  chunkIndex: number;
  headingPath: string[];
  content: string;
  tokenCount: number;
  url: string;
  title: string | null;
}

export const hitColumns = {
  chunkId: chunks.id,
  sourceId: chunks.sourceId,
  chunkIndex: chunks.chunkIndex,
  headingPath: chunks.headingPath,
  content: chunks.content,
  tokenCount: chunks.tokenCount,
  url: sources.url,
  title: sources.title,
};

export interface SearchOptions {
  k?: number;
  sourceIds?: string[];
}

export const SEARCH_DEFAULTS = { k: 5, maxK: 50 } as const;

export function checkK(k: number = SEARCH_DEFAULTS.k): number {
  if (!Number.isInteger(k) || k < 1 || k > SEARCH_DEFAULTS.maxK) {
    throw new RangeError(`k must be an integer from 1 to ${SEARCH_DEFAULTS.maxK}`);
  }
  return k;
}

export function checkQuery(query: string): void {
  if (!query.trim()) throw new RangeError("query must not be empty");
}

export function sourceFilter(sourceIds: string[] | undefined) {
  return sourceIds ? inArray(chunks.sourceId, sourceIds) : undefined;
}
