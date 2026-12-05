import { withoutBoilerplate } from "../ingest/boilerplate.js";
import { chunkText, estimateTokens } from "../ingest/chunk.js";
import type { TextChunk } from "../ingest/chunk.js";
import { embeddingTitle } from "../ingest/store.js";

/*
 * Builds the chunks for one eval SETTING, in memory (nothing is written to
 * the database). The same document, chunked in different ways, so the
 * settings can be compared on the same questions.
 */

export interface CorpusSetting {
  label: string;
  chunkTokens: number;
  overlapTokens: number;
  /** Drop reference lists etc. (see ingest/boilerplate.ts; ingest does this by default). */
  skipBoilerplate: boolean;
  /** Merge chunks under a quarter of chunkTokens into a neighbour (see mergeTinyChunks). */
  mergeTiny: boolean;
}

export interface EvalChunk extends TextChunk {
  /** What the embedder gets as `title` (doc title > heading path), as in ingest. */
  title: string | undefined;
}

export function buildCorpus(
  doc: { text: string; title: string | null },
  setting: CorpusSetting,
): EvalChunk[] {
  let pieces = chunkText(doc.text, {
    chunkTokens: setting.chunkTokens,
    overlapTokens: setting.overlapTokens,
  });
  if (setting.skipBoilerplate) pieces = withoutBoilerplate(pieces); // the same filter as ingest
  if (setting.mergeTiny) pieces = mergeTinyChunks(pieces, setting.chunkTokens);
  return pieces.map((c, index) => ({ ...c, index, title: embeddingTitle(doc.title, c) }));
}

/**
 * A chunk under a quarter of chunkTokens (a short section, like the 23-token
 * "Improvements" intro) carries little meaning on its own. Merge it into the
 * NEXT chunk, or else the previous one, if that chunk is in the same
 * top-level section and the result still fits. The merged chunk keeps the
 * heading path the two share ("Improvements" for "Improvements" +
 * "Improvements > Encoder").
 */
export function mergeTinyChunks(
  chunks: TextChunk[],
  chunkTokens: number,
  count: (text: string) => number = estimateTokens,
): TextChunk[] {
  const isTiny = (c: TextChunk) => c.tokenCount < chunkTokens / 4;
  const out: TextChunk[] = [];
  let pending: TextChunk | null = null; // a tiny chunk waiting for its next neighbour

  /** Merged chunk, or null if they're in different top-level sections or it wouldn't fit. */
  const tryMerge = (a: TextChunk, b: TextChunk): TextChunk | null => {
    if ((a.headingPath[0] ?? "") !== (b.headingPath[0] ?? "")) return null;
    // The chunker only overlaps chunks of the SAME section.
    const sameSection = a.headingPath.join("\u0000") === b.headingPath.join("\u0000");
    const content = sameSection
      ? joinWithoutOverlap(a.content, b.content)
      : `${a.content}\n\n${b.content}`;
    const tokenCount = count(content);
    if (tokenCount > chunkTokens) return null;
    return {
      index: a.index,
      content,
      headingPath: commonPrefix(a.headingPath, b.headingPath),
      tokenCount,
    };
  };
  /** Into the previous output chunk if possible, else on its own. */
  const flushBackward = (tiny: TextChunk) => {
    const prev = out.at(-1);
    const merged = prev ? tryMerge(prev, tiny) : null;
    if (merged) out[out.length - 1] = merged;
    else out.push(tiny);
  };

  for (const chunk of chunks) {
    let current = chunk;
    if (pending) {
      const merged = tryMerge(pending, current);
      if (merged) current = merged;
      else flushBackward(pending);
      pending = null;
    }
    if (isTiny(current))
      pending = current; // may grow further with the next one
    else out.push(current);
  }
  if (pending) flushBackward(pending);
  return out.map((c, index) => ({ ...c, index }));
}

/** An overlap is whole sentences; shorter "matches" (a shared letter) are coincidences. */
const MIN_OVERLAP_CHARS = 20;

/** Joins two chunks; if b starts with the end of a (the chunker's overlap), that text appears once. */
export function joinWithoutOverlap(a: string, b: string): string {
  // Longest candidate first, so the real overlap wins over a shorter coincidence.
  for (let at = Math.max(0, a.length - b.length); at <= a.length - MIN_OVERLAP_CHARS; at++) {
    const tail = a.slice(at);
    if (b.startsWith(tail)) return a + b.slice(tail.length);
  }
  return `${a}\n\n${b}`;
}

function commonPrefix(a: string[], b: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < Math.min(a.length, b.length) && a[i] === b[i]; i++) out.push(a[i]!);
  return out;
}
