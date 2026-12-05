import { withoutBoilerplate } from "../ingest/boilerplate.js";
import { chunkText, estimateTokens } from "../ingest/chunk.js";
import type { TextChunk } from "../ingest/chunk.js";
import { embeddingTitle } from "../ingest/store.js";

export interface CorpusSetting {
  label: string;
  chunkTokens: number;
  overlapTokens: number;
  skipBoilerplate: boolean;
  mergeTiny: boolean;
}

export interface EvalChunk extends TextChunk {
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
  if (setting.skipBoilerplate) pieces = withoutBoilerplate(pieces);
  if (setting.mergeTiny) pieces = mergeTinyChunks(pieces, setting.chunkTokens);
  return pieces.map((c, index) => ({ ...c, index, title: embeddingTitle(doc.title, c) }));
}

// fold a chunk under a quarter of chunkTokens into the next (else previous) chunk of the same top-level section, if it fits
export function mergeTinyChunks(
  chunks: TextChunk[],
  chunkTokens: number,
  count: (text: string) => number = estimateTokens,
): TextChunk[] {
  const isTiny = (c: TextChunk) => c.tokenCount < chunkTokens / 4;
  const out: TextChunk[] = [];
  let pending: TextChunk | null = null; // a tiny chunk waiting for its next neighbour

  const tryMerge = (a: TextChunk, b: TextChunk): TextChunk | null => {
    if ((a.headingPath[0] ?? "") !== (b.headingPath[0] ?? "")) return null;
    // the chunker only overlaps chunks of the same section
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
    if (isTiny(current)) pending = current;
    else out.push(current);
  }
  if (pending) flushBackward(pending);
  return out.map((c, index) => ({ ...c, index }));
}

// real overlap is whole sentences; shorter matches (a shared letter) are coincidences
const MIN_OVERLAP_CHARS = 20;

export function joinWithoutOverlap(a: string, b: string): string {
  // longest candidate first so the real overlap beats a shorter coincidence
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
