import type { Embedder } from "@repo/ai-core";
import { findSimilarQueries } from "@repo/db";
import type { Database, NewQueryCacheRow } from "@repo/db";
import { hasDemoMarker, normaliseUrl, semanticGuard } from "@repo/shared-types";
import type { JobInput } from "@repo/shared-types";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { DB } from "../database/database.module.js";
import { loadCachedReport } from "./cached-report.js";
import type { CacheHit } from "./cached-report.js";

/** DI tokens. EMBEDDER is null when the semantic cache is off (no API key). */
export const EMBEDDER = Symbol("EMBEDDER");
export const SEMANTIC_CACHE_THRESHOLD = Symbol("SEMANTIC_CACHE_THRESHOLD");

/** The query_cache row to insert with a NEW job (pending), minus the job id. */
export type PendingCacheEntry = Omit<NewQueryCacheRow, "jobId">;

/**
 * What the lookup saw (8.3), stored on the job row for `pnpm cache:report`.
 * The CLOSEST candidate: the match on a hit, the near-miss on a miss.
 */
export interface SemanticMeasurement {
  threshold: number;
  similarity: number | null;
  candidateJobId: string | null;
  /** The closest candidate passed the threshold, but this guard refused it. */
  blockedBy: "numbers" | "names" | null;
}

export interface SemanticLookup {
  hit: CacheHit | null;
  measurement: SemanticMeasurement;
}

/**
 * Phase 8.2/8.3: the READ side of the semantic cache, used after an exact miss.
 *
 *   embed the question (~500 ms: the network call dominates)
 *   → the 5 nearest ACTIVE rows for the same model and URL (pgvector, HNSW)
 *   → the first with similarity ≥ threshold that NO GUARD blocks wins
 *
 * The GUARDS (semanticGuard): a changed number or a changed name barely
 * moves an embedding (Q3→Q4 0.982, "Google Sheets"→"Google Slides" 0.926),
 * so both are checked by plain rules. They can only block a hit.
 *
 * FAILS OPEN like the exact cache: an embedding error or timeout, or a DB
 * error, is a miss. Logs carry similarity scores and job ids, never the
 * question text (`pnpm cache:probe` / `cache:report` show texts, locally).
 */
@Injectable()
export class SemanticCacheService {
  private readonly logger = new Logger(SemanticCacheService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(EMBEDDER) private readonly embedder: Embedder | null,
    @Inject(SEMANTIC_CACHE_THRESHOLD) readonly threshold: number,
  ) {}

  /**
   * The question's vector, as the pending row to store with a new job. Null
   * when there's none to compute: cache off, a demo run, or the call failed.
   * Used by every lookup, and on its own for a BYPASS: the fresh answer must
   * still be indexed, so the next similar question finds it.
   */
  async embed(input: JobInput): Promise<PendingCacheEntry | null> {
    // A demo run is meant to be watched; it never gets (or gives) a cached answer.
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

  /** The nearest active entries → a hit, or the measurement of a miss. */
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
      // Candidates are closest first: once one is below the threshold, all are.
      if (c.similarity < this.threshold) break;
      const blocked = semanticGuard(entry.queryText, c.queryText);
      if (blocked) {
        if (i === 0) measurement.blockedBy = blocked;
        continue;
      }
      const cached = await loadCachedReport(this.db, c.jobId);
      if (!cached) continue; // expired early, or no longer fits the schema
      return {
        hit: {
          kind: "semantic",
          sourceJobId: c.jobId,
          ...cached,
          similarity: c.similarity,
          matchedQuery: c.queryText,
        },
        // The MATCH, even if a closer candidate was blocked by a guard.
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
