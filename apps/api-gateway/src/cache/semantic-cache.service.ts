import type { Embedder } from "@repo/ai-core";
import { findSimilarQueries } from "@repo/db";
import type { Database, NewQueryCacheRow } from "@repo/db";
import { hasDemoMarker, normaliseUrl, semanticGuard } from "@repo/shared-types";
import type { JobInput } from "@repo/shared-types";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { DB } from "../database/database.module.js";
import { loadCachedReport } from "./cached-report.js";
import type { CacheHit } from "./cached-report.js";

// null when the semantic cache is off (no api key)
export const EMBEDDER = Symbol("EMBEDDER");
export const SEMANTIC_CACHE_THRESHOLD = Symbol("SEMANTIC_CACHE_THRESHOLD");

export type PendingCacheEntry = Omit<NewQueryCacheRow, "jobId">;

// describes the closest candidate: the match on a hit, the near-miss on a miss
export interface SemanticMeasurement {
  threshold: number;
  similarity: number | null;
  candidateJobId: string | null;
  blockedBy: "numbers" | "names" | null;
}

export interface SemanticLookup {
  hit: CacheHit | null;
  measurement: SemanticMeasurement;
}

// fails open like the exact cache. semanticGuard exists because a changed number or
// name barely moves the embedding (Q3 vs Q4 scores ~0.98). never log the question text.
@Injectable()
export class SemanticCacheService {
  private readonly logger = new Logger(SemanticCacheService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(EMBEDDER) private readonly embedder: Embedder | null,
    @Inject(SEMANTIC_CACHE_THRESHOLD) readonly threshold: number,
  ) {}

  // also called on bypass, so the fresh answer still gets indexed
  async embed(input: JobInput): Promise<PendingCacheEntry | null> {
    // demo runs never read or write the cache
    if (!this.embedder || hasDemoMarker(input.query)) return null;
    try {
      return {
        queryText: input.query,
        queryEmbedding: await this.embedder.embedQuery(input.query),
        embeddingModel: this.embedder.model,
        urlKey: input.url ? normaliseUrl(input.url) : null,
      };
    } catch (err) {
      this.logger.warn(`semantic cache: embedding failed, treated as a miss: ${String(err)}`);
      return null;
    }
  }

  async search(entry: PendingCacheEntry): Promise<SemanticLookup> {
    const measurement: SemanticMeasurement = {
      threshold: this.threshold,
      similarity: null,
      candidateJobId: null,
      blockedBy: null,
    };
    let candidates;
    try {
      candidates = await findSimilarQueries(this.db, {
        embedding: entry.queryEmbedding,
        model: entry.embeddingModel,
        urlKey: entry.urlKey ?? null,
      });
    } catch (err) {
      this.logger.warn(`semantic cache: search failed, treated as a miss: ${String(err)}`);
      return { hit: null, measurement };
    }

    const closest = candidates[0];
    if (closest) {
      measurement.similarity = closest.similarity;
      measurement.candidateJobId = closest.jobId;
    }
    for (const [i, c] of candidates.entries()) {
      // sorted closest first
      if (c.similarity < this.threshold) break;
      const blocked = semanticGuard(entry.queryText, c.queryText);
      if (blocked) {
        if (i === 0) measurement.blockedBy = blocked;
        continue;
      }
      const cached = await loadCachedReport(this.db, c.jobId);
      if (!cached) continue;
      return {
        hit: {
          kind: "semantic",
          sourceJobId: c.jobId,
          ...cached,
          similarity: c.similarity,
          matchedQuery: c.queryText,
        },
        // report the match, even if a closer candidate was blocked
        measurement: {
          ...measurement,
          similarity: c.similarity,
          candidateJobId: c.jobId,
          blockedBy: null,
        },
      };
    }
    return { hit: null, measurement };
  }
}
