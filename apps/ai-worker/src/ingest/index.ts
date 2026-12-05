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
  redirects: string[];
}

export async function fetchSource(url: string, options?: SafeFetchOptions): Promise<FetchedSource> {
  const page = await safeFetch(url, options);
  return { ...extractDocument(page), redirects: page.redirects };
}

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
