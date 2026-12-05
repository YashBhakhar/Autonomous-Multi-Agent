import { index, pgTable, text, timestamp, uniqueIndex, uuid, vector } from "drizzle-orm/pg-core";
import { jobs } from "./jobs.js";
import { EMBEDDING_DIMENSIONS } from "./vectors.js";

const timestamptz = () => timestamp({ withTimezone: true, mode: "date" });

/**
 * The SEMANTIC cache (Phase 8.2): one row per research job whose question may
 * answer later, SIMILAR questions. Lookup = "nearest active row by cosine
 * distance, above a threshold" (see query-cache.ts).
 *
 * Lives in pgvector, not Redis: Redis 7 has no vector search (that arrived
 * with Redis Stack / Redis 8), and pgvector is already here, next to `jobs`.
 *
 * TWO-PHASE row, so each question is embedded ONCE:
 *  1. the gateway embeds the query for the lookup; on a miss it inserts this
 *     row with that vector and `expires_at` NULL ("pending": never matched);
 *  2. the worker ACTIVATES it (expires_at = now() + TTL) when the job
 *     completes with a report that may be cached. A failed or unverified job
 *     leaves it pending, and the hourly sweep deletes it.
 */
export const queryCache = pgTable(
  "query_cache",
  {
    id: uuid().primaryKey().defaultRandom(),
    // The question as the user typed it: shown in logs and in the hit event,
    // and needed for the number guard (sameNumbers).
    queryText: text().notNull(),
    queryEmbedding: vector({ dimensions: EMBEDDING_DIMENSIONS }).notNull(),
    // Only vectors from the SAME model are comparable (as with chunks).
    embeddingModel: text().notNull(),
    // One row per job; deleting the job deletes its cache row, so a hit can
    // never point at a job that doesn't exist.
    jobId: uuid()
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    // The normalised URL, or null for a question without a URL. A hit needs
    // the SAME value: the same question about another page is another job.
    // (The blueprint's url_content_hash: the gateway can't know the content
    // without fetching, see 8.1; revisited in 8.3.)
    urlKey: text(),
    // Phase 8.3: sha256 of the page text this answer was built from
    // (sources.content_hash), set on activation; null without a URL. When a
    // later job fetches the same URL and sees ANOTHER hash, the page changed:
    // rows built from the old content are expired (cache-writer.ts).
    contentHash: text(),
    // NULL = pending (not servable yet). Set by the worker on activation.
    expiresAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    // Approximate nearest-neighbour index for `ORDER BY query_embedding <=> $1`.
    // vector_cosine_ops must match the operator (<=> = cosine distance).
    index("query_cache_embedding_hnsw_idx").using("hnsw", t.queryEmbedding.op("vector_cosine_ops")),
    uniqueIndex("query_cache_job_id_idx").on(t.jobId), // activation looks rows up by job
    index("query_cache_expires_at_idx").on(t.expiresAt), // the hourly sweep
  ],
);

export type QueryCacheRow = typeof queryCache.$inferSelect;
export type NewQueryCacheRow = typeof queryCache.$inferInsert;
