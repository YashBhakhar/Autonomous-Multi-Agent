import { index, pgTable, text, timestamp, uniqueIndex, uuid, vector } from "drizzle-orm/pg-core";
import { jobs } from "./jobs.js";
import { EMBEDDING_DIMENSIONS } from "./vectors.js";

const timestamptz = () => timestamp({ withTimezone: true, mode: "date" });

// semantic cache lives in pgvector (redis 7 has no vector search). rows start
// pending (expires_at null) and the worker activates them when the job completes
export const queryCache = pgTable(
  "query_cache",
  {
    id: uuid().primaryKey().defaultRandom(),
    queryText: text().notNull(),
    queryEmbedding: vector({ dimensions: EMBEDDING_DIMENSIONS }).notNull(),
    embeddingModel: text().notNull(),
    // cascade so a hit never points at a deleted job
    jobId: uuid()
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    // normalised URL; a hit needs the same value (null = no URL)
    urlKey: text(),
    // sha256 of the page text it was built from; a new hash for the same URL expires old rows
    contentHash: text(),
    // null = pending, never served
    expiresAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    // opclass must match the operator: vector_cosine_ops for <=>
    index("query_cache_embedding_hnsw_idx").using("hnsw", t.queryEmbedding.op("vector_cosine_ops")),
    uniqueIndex("query_cache_job_id_idx").on(t.jobId),
    index("query_cache_expires_at_idx").on(t.expiresAt), // the hourly sweep
  ],
);

export type QueryCacheRow = typeof queryCache.$inferSelect;
export type NewQueryCacheRow = typeof queryCache.$inferInsert;
