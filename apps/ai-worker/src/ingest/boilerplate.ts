import type { TextChunk } from "./chunk.js";

/**
 * Top-level sections that are lists of links and citations, not prose. They
 * share the topic's vocabulary (paper titles!) without answering anything,
 * so they crowd real answers out of the top k. Measured in 6.6: with them,
 * hybrid search (keyword OR) found 9/10 answers; without them, 10/10.
 */
export const BOILERPLATE_SECTIONS = [
  "references",
  "see also",
  "external links",
  "notes",
  "further reading",
  "bibliography",
  "sources",
];

export function isBoilerplate(chunk: Pick<TextChunk, "headingPath">): boolean {
  return BOILERPLATE_SECTIONS.includes((chunk.headingPath[0] ?? "").trim().toLowerCase());
}

/** Drops boilerplate chunks and renumbers the rest 0, 1, 2... (chunk_index has no gaps). */
export function withoutBoilerplate(chunks: TextChunk[]): TextChunk[] {
  return chunks.filter((c) => !isBoilerplate(c)).map((c, index) => ({ ...c, index }));
}
