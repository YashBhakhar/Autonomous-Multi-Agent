import type { Embedder } from "@repo/ai-core";
import type { Database } from "@repo/db";
import { extractDocument } from "./extract.js";
import type { ExtractedDocument } from "./extract.js";
import { safeFetch } from "./safe-fetch.js";
import type { SafeFetchOptions } from "./safe-fetch.js";
import { ingestDocument } from "./store.js";
import type { IngestOptions, IngestResult } from "./store.js";

export { isBlockedAddress } from "./address-policy.js";
export { BOILERPLATE_SECTIONS, isBoilerplate, withoutBoilerplate } from "./boilerplate.js";
export { CHUNK_DEFAULTS, chunkText, estimateTokens } from "./chunk.js";
export type { ChunkOptions, TextChunk } from "./chunk.js";
export { FetchSourceError } from "./errors.js";
export type { FetchSourceErrorCode } from "./errors.js";
export type { ExtractedDocument } from "./extract.js";
export { ALLOWED_MEDIA_TYPES, FETCH_LIMITS } from "./safe-fetch.js";
export type { FetchedPage, SafeFetchOptions } from "./safe-fetch.js";
export { embeddingTitle, ingestDocument } from "./store.js";
export type { IngestOptions, IngestResult } from "./store.js";

export interface FetchedSource extends ExtractedDocument {
  /** Redirect hops that were followed (each one passed the SSRF checks). */
  redirects: string[];
}

/**
 * Phase 6.1 in one call: a user-supplied URL → clean text + content_hash.
 * Throws FetchSourceError (with `code` and `retryable`) on any rejection.
 * Storing it is ingestDocument's job (6.3); ingestUrl below does both.
 */
export async function fetchSource(url: string, options?: SafeFetchOptions): Promise<FetchedSource> {
  const page = await safeFetch(url, options);
  return { ...extractDocument(page), redirects: page.redirects };
}

/**
 * Phase 6.1 + 6.2 + 6.3: URL → safe fetch → text → chunks → embeddings → Postgres.
 * Ingesting the same content twice adds nothing (see ingestDocument).
 */
export async function ingestUrl(
  db: Database,
  embedder: Embedder,
  url: string,
  options: IngestOptions & { fetch?: SafeFetchOptions } = {},
): Promise<IngestResult & { title: string | null; url: string }> {
  const doc = await fetchSource(url, options.fetch);
  const result = await ingestDocument(db, embedder, doc, options);
  return { ...result, title: doc.title, url: doc.url };
}
