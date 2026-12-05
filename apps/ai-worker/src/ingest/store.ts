import type { Embedder } from "@repo/ai-core";
import { chunks, sources } from "@repo/db";
import type { Database, NewChunk } from "@repo/db";
import { count, eq } from "drizzle-orm";
import { withoutBoilerplate } from "./boilerplate.js";
import { chunkText } from "./chunk.js";
import type { ChunkOptions, TextChunk } from "./chunk.js";
import { FetchSourceError } from "./errors.js";
import type { ExtractedDocument } from "./extract.js";

/**
 * Phase 6.3: stores a fetched document as a `sources` row + embedded `chunks`.
 *
 *   doc ──► same content_hash already stored? ──yes──► "already_ingested" (no API call)
 *            │ no
 *            ▼
 *         chunk ──► embed (Gemini, outside any transaction) ──► BEGIN
 *                                                                insert source (ON CONFLICT DO NOTHING)
 *                                                                insert all chunks
 *                                                               COMMIT
 *
 * - The hash check BEFORE embedding saves quota and time; it is an
 *   optimisation, not the guarantee. Two jobs ingesting the same page at the
 *   same moment both pass it. The UNIQUE index on content_hash is the
 *   guarantee: the second insert does nothing and that job reports
 *   "already_ingested" (its embeddings are wasted, but nothing is duplicated).
 * - Source + chunks commit together or not at all. A source without chunks
 *   would make the hash check skip a page that was never embedded, forever.
 * - The slow network call (embedding) happens BEFORE the transaction: an
 *   open transaction holds a pooled connection, and locks, for its whole duration.
 */

export interface IngestResult {
  sourceId: string;
  status: "created" | "already_ingested";
  chunkCount: number;
}

export interface IngestOptions {
  chunk?: ChunkOptions;
  /** Keep References / See also / External links... (dropped by default, see boilerplate.ts). */
  keepBoilerplate?: boolean;
}

export async function ingestDocument(
  db: Database,
  embedder: Embedder,
  doc: ExtractedDocument,
  options: IngestOptions = {},
): Promise<IngestResult> {
  const existing = await findSource(db, doc.contentHash);
  if (existing) return existing;

  const all = chunkText(doc.text, options.chunk);
  const pieces = options.keepBoilerplate ? all : withoutBoilerplate(all);
  if (pieces.length === 0) {
    // Only headings (or only reference lists), no body text: nothing worth searching.
    throw new FetchSourceError("no_content", `${doc.url} has no text to index`, false);
  }
  const vectors = await embedder.embedDocuments(
    pieces.map((c) => ({ text: c.content, title: embeddingTitle(doc.title, c) })),
  );

  return db.transaction(async (tx) => {
    const [source] = await tx
      .insert(sources)
      .values({ url: doc.url, contentHash: doc.contentHash, title: doc.title })
      .onConflictDoNothing({ target: sources.contentHash })
      .returning({ id: sources.id });
    if (!source) {
      // Lost the race described above: another job committed this content first.
      const winner = await findSource(tx, doc.contentHash);
      if (!winner) throw new Error(`source ${doc.contentHash} conflicted but can't be found`);
      return winner;
    }
    // One multi-row INSERT. (Postgres caps a statement at 65,535 parameters,
    // 7 per row here ≈ 9,000 chunks: far beyond one web page.)
    await tx.insert(chunks).values(toChunkRows(source.id, pieces, vectors, embedder.model));
    return { sourceId: source.id, status: "created", chunkCount: pieces.length };
  });
}

/**
 * "Contextual chunk header": what the chunk is part of, e.g.
 * "Retrieval-augmented generation > Techniques > Chunking". A chunk saying
 * "This reduces hallucinations" doesn't say WHAT does; the title does.
 * It goes to Gemini's `title` field, so the STORED content stays exactly the
 * page text (keyword search and citations are unaffected).
 */
export function embeddingTitle(docTitle: string | null, chunk: TextChunk): string | undefined {
  const parts = [docTitle, ...chunk.headingPath].filter((p): p is string => Boolean(p?.trim()));
  return parts.length > 0 ? parts.join(" > ") : undefined;
}

export function toChunkRows(
  sourceId: string,
  pieces: TextChunk[],
  vectors: number[][],
  model: string,
): NewChunk[] {
  if (vectors.length !== pieces.length) {
    throw new Error(`${pieces.length} chunks but ${vectors.length} vectors`);
  }
  return pieces.map((c, i) => ({
    sourceId,
    chunkIndex: c.index,
    content: c.content,
    headingPath: c.headingPath,
    tokenCount: c.tokenCount,
    embedding: vectors[i]!,
    embeddingModel: model,
  }));
}

type Queryable = Pick<Database, "select">;

async function findSource(db: Queryable, contentHash: string): Promise<IngestResult | null> {
  const [row] = await db
    .select({ id: sources.id, chunkCount: count(chunks.id) })
    .from(sources)
    .leftJoin(chunks, eq(chunks.sourceId, sources.id))
    .where(eq(sources.contentHash, contentHash))
    .groupBy(sources.id);
  return row ? { sourceId: row.id, status: "already_ingested", chunkCount: row.chunkCount } : null;
}
