import type { Embedder } from "@repo/ai-core";
import { chunks, sources } from "@repo/db";
import type { Database, NewChunk } from "@repo/db";
import { count, eq } from "drizzle-orm";
import { withoutBoilerplate } from "./boilerplate.js";
import { chunkText } from "./chunk.js";
import type { ChunkOptions, TextChunk } from "./chunk.js";
import { FetchSourceError } from "./errors.js";
import type { ExtractedDocument } from "./extract.js";

export interface IngestResult {
  sourceId: string;
  status: "created" | "already_ingested";
  chunkCount: number;
}

export interface IngestOptions {
  chunk?: ChunkOptions;
  keepBoilerplate?: boolean;
}

export async function ingestDocument(
  db: Database,
  embedder: Embedder,
  doc: ExtractedDocument,
  options: IngestOptions = {},
): Promise<IngestResult> {
  // saves an embedding call; the unique index on content_hash is the real dedupe guarantee
  const existing = await findSource(db, doc.contentHash);
  if (existing) return existing;

  const all = chunkText(doc.text, options.chunk);
  const pieces = options.keepBoilerplate ? all : withoutBoilerplate(all);
  if (pieces.length === 0) {
    throw new FetchSourceError("no_content", `${doc.url} has no text to index`, false);
  }
  const vectors = await embedder.embedDocuments(
    pieces.map((c) => ({ text: c.content, title: embeddingTitle(doc.title, c) })),
  );

  // embed before opening the transaction so it doesn't hold a connection during the api call.
  // source and chunks commit together, or the hash check would skip an unembedded page forever.
  return db.transaction(async (tx) => {
    const [source] = await tx
      .insert(sources)
      .values({ url: doc.url, contentHash: doc.contentHash, title: doc.title })
      .onConflictDoNothing({ target: sources.contentHash })
      .returning({ id: sources.id });
    if (!source) {
      // another job committed the same content first
      const winner = await findSource(tx, doc.contentHash);
      if (!winner) throw new Error(`source ${doc.contentHash} conflicted but can't be found`);
      return winner;
    }
    // single insert is fine: 65,535 param limit / 7 per row is ~9k chunks
    await tx.insert(chunks).values(toChunkRows(source.id, pieces, vectors, embedder.model));
    return { sourceId: source.id, status: "created", chunkCount: pieces.length };
  });
}

// sent as gemini's title field so the stored content stays the raw page text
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
