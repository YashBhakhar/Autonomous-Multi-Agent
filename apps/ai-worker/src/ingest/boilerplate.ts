import type { TextChunk } from "./chunk.js";

// link/citation sections share the topic's vocabulary and crowd real answers out of the top k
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

// renumbers so chunk_index stays gapless
export function withoutBoilerplate(chunks: TextChunk[]): TextChunk[] {
  return chunks.filter((c) => !isBoilerplate(c)).map((c, index) => ({ ...c, index }));
}
