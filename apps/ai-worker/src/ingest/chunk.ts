/**
 * Phase 6.2: splits a document's text into overlapping chunks for embedding.
 *
 * Two stages:
 *  1. SECTIONS: the extractor (extract.ts) writes headings as "## Title"
 *     lines. We cut the text at those lines and remember the heading path
 *     (["Types", "Blind"]) of every section. A chunk never spans two
 *     sections, so its heading path is always exact.
 *  2. RECURSIVE SPLIT + MERGE inside each section: cut at the biggest
 *     natural boundary that makes the pieces small enough (paragraph, then
 *     line, sentence, clause, word, and as a last resort characters), then
 *     pack consecutive pieces into chunks of up to `chunkTokens`, starting
 *     each new chunk with the last ~`overlapTokens` of the previous one.
 */

export interface TextChunk {
  /** Position in the document: 0, 1, 2... Becomes `chunks.chunk_index`. */
  index: number;
  content: string;
  /** Headings above this chunk, outermost first: ["Types", "Blind"]. [] before the first heading. */
  headingPath: string[];
  /** Estimated with the same `countTokens` the chunker used. */
  tokenCount: number;
}

export interface ChunkOptions {
  /** Upper bound per chunk. */
  chunkTokens?: number;
  /** How much of the end of a chunk is repeated at the start of the next one (upper bound). */
  overlapTokens?: number;
  /** How to measure text. Defaults to estimateTokens. */
  countTokens?: (text: string) => number;
}

export const CHUNK_DEFAULTS = { chunkTokens: 800, overlapTokens: 100 } as const;

/**
 * Rough token count: 4 characters per token.
 *
 * Every model has its OWN tokenizer (Gemini's differs from GPT's), so a
 * "token" is never an exact unit across models. Measured against
 * gemini-embedding-001's countTokens API (Phase 6.2):
 *   - English prose (Wikipedia "Overview"):   4.73 chars/token → we OVER-estimate by ~15 %
 *   - a reference list (names, dates, URLs):  2.69 chars/token → we UNDER-estimate by ~33 %
 * Worst case, an "800-token" chunk is ~1,200 real tokens: still well under the
 * model's 2,048-token input limit. So an estimate is enough for chunking, and
 * it avoids an API call (or a tokenizer download) per chunk.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Split points, biggest first. Each is a zero-width lookbehind, so the
 * separator stays at the END of the left piece: joining the pieces gives the
 * original text back, character for character.
 */
const SEPARATORS: RegExp[] = [
  /(?<=\n\n)/, // paragraphs
  /(?<=\n)/, // lines (list items, verse, addresses)
  /(?<=[.!?]["')\]]?\s)/, // sentences
  /(?<=[;:,]\s)/, // clauses
  /(?<=\s)/, // words
];

const HEADING_LINE = /^(#{1,6}) +(.+)$/;

export function chunkText(text: string, options: ChunkOptions = {}): TextChunk[] {
  const chunkTokens = options.chunkTokens ?? CHUNK_DEFAULTS.chunkTokens;
  const overlapTokens = options.overlapTokens ?? CHUNK_DEFAULTS.overlapTokens;
  const count = options.countTokens ?? estimateTokens;
  if (!(chunkTokens > 0)) throw new RangeError("chunkTokens must be > 0");
  if (!(overlapTokens >= 0 && overlapTokens < chunkTokens)) {
    throw new RangeError("overlapTokens must be >= 0 and < chunkTokens");
  }

  // Pieces are cut to leave room for the overlap: carried overlap + any one
  // piece always fits in a chunk. Cut to the full chunkTokens instead, and a
  // paragraph that nearly fills a chunk by itself would push the overlap out.
  const pieceTokens = chunkTokens - overlapTokens;
  const chunks: TextChunk[] = [];
  for (const section of splitSections(text)) {
    const pieces = splitRecursive(section.body, pieceTokens, count, 0);
    for (const content of mergePieces(pieces, chunkTokens, overlapTokens, count)) {
      chunks.push({
        index: chunks.length,
        content,
        headingPath: section.headingPath,
        tokenCount: count(content),
      });
    }
  }
  return chunks;
}

// --- Stage 1: sections -----------------------------------------------------------

interface Section {
  headingPath: string[];
  body: string;
}

/**
 * Cuts the text at heading lines. The path works like a folder path: a
 * "## B" after "## A" replaces A; a "### C" after "## B" goes inside B.
 * A heading with no text under it (e.g. "## Types" directly followed by
 * "### Basic") yields no section of its own, but stays in its children's path.
 * Inside a ``` code fence nothing is a heading: "# comment" is code there.
 */
function splitSections(text: string): Section[] {
  const sections: Section[] = [];
  const stack: Array<{ level: number; title: string }> = [];
  let lines: string[] = [];
  let inFence = false;

  const flush = () => {
    const body = lines.join("\n").trim();
    if (body) sections.push({ headingPath: stack.map((h) => h.title), body });
    lines = [];
  };

  for (const line of text.split("\n")) {
    if (line.startsWith("```")) inFence = !inFence;
    const match = inFence ? null : HEADING_LINE.exec(line);
    if (!match) {
      lines.push(line);
      continue;
    }
    flush(); // the text so far belongs to the PREVIOUS heading
    const level = match[1]!.length;
    while (stack.length > 0 && stack.at(-1)!.level >= level) stack.pop();
    stack.push({ level, title: match[2]!.trim() });
  }
  flush();
  return sections;
}

// --- Stage 2: recursive split, then merge with overlap -----------------------------

/** Cuts `text` into pieces that each fit in `max` tokens, at the biggest boundary that works. */
function splitRecursive(
  text: string,
  max: number,
  count: (t: string) => number,
  level: number,
): string[] {
  if (count(text) <= max) return [text];
  const separator = SEPARATORS[level];
  if (!separator) return hardSplit(text, max, count); // one giant "word" (a URL, base64...)

  const pieces: string[] = [];
  for (const part of text.split(separator)) {
    if (!part) continue;
    if (count(part) <= max) pieces.push(part);
    else pieces.push(...splitRecursive(part, max, count, level + 1)); // too big: try a smaller boundary
  }
  return pieces;
}

/** Last resort: fixed-size character slices. */
function hardSplit(text: string, max: number, count: (t: string) => number): string[] {
  let size = Math.max(1, Math.floor((text.length * max) / count(text)));
  while (size > 1 && count(text.slice(0, size)) > max) size = Math.floor(size / 2);
  const pieces: string[] = [];
  for (let i = 0; i < text.length; i += size) pieces.push(text.slice(i, i + size));
  return pieces;
}

interface Piece {
  text: string;
  tokens: number;
}

/**
 * Packs pieces into chunks of up to `max` tokens. After closing a chunk, its
 * last ~`overlap` tokens are carried into the next one (see overlapTail), so
 * a fact that straddles the boundary is whole in at least one chunk.
 */
function mergePieces(
  pieces: string[],
  max: number,
  overlap: number,
  count: (t: string) => number,
): string[] {
  const chunks: string[] = [];
  let window: Piece[] = [];
  let windowTokens = 0;
  let fresh = 0; // pieces WITH TEXT added since the last chunk was closed

  const close = () => {
    const content = window
      .map((p) => p.text)
      .join("")
      .trim();
    if (content) chunks.push(content);
    fresh = 0;
  };

  for (const text of pieces) {
    const tokens = count(text);
    if (windowTokens + tokens > max) {
      if (fresh > 0) {
        close();
        window = overlapTail(window, overlap, count);
        windowTokens = window.reduce((sum, p) => sum + p.tokens, 0);
      }
      // The carried overlap must still leave room for this piece.
      while (window.length > 0 && windowTokens + tokens > max) {
        windowTokens -= window.shift()!.tokens;
      }
    }
    window.push({ text, tokens });
    windowTokens += tokens;
    // A whitespace-only piece (the " " between two spaces, a third "\n")
    // is not new content. Counted as fresh, it closed a chunk that was the
    // overlap plus blanks: a duplicate of the previous chunk's end, found by
    // chunk.property.test.ts (10.1).
    if (text.trim()) fresh++;
  }
  // Only if something new arrived: otherwise the window is pure overlap,
  // already the end of the previous chunk, and would be a duplicate.
  if (fresh > 0) close();
  return chunks;
}

/**
 * The end of a closed chunk, worth at most `budget` tokens, to start the next.
 *
 * Whole pieces are carried while they fit. A piece too big to carry whole is
 * the usual case for real prose (a 250-token paragraph vs a 100-token
 * budget), so it is split again at smaller boundaries and only its last
 * sentences are carried. Without that step, overlap would silently be zero
 * on most real documents. The overlap starts mid-sentence only if a single
 * sentence is bigger than the budget.
 */
function overlapTail(window: Piece[], budget: number, count: (t: string) => number): Piece[] {
  const tail: Piece[] = [];
  let used = 0;
  for (let i = window.length - 1; i >= 0 && used < budget; i--) {
    const piece = window[i]!;
    if (used + piece.tokens <= budget) {
      tail.unshift(piece);
      used += piece.tokens;
      continue;
    }
    const subPieces = splitRecursive(piece.text, budget - used, count, 0);
    for (let j = subPieces.length - 1; j >= 0; j--) {
      const tokens = count(subPieces[j]!);
      if (used + tokens > budget) break;
      tail.unshift({ text: subPieces[j]!, tokens });
      used += tokens;
    }
    break; // anything earlier would leave a gap: the overlap must be contiguous
  }
  // The overlap must not be the WHOLE chunk: the next chunk would then
  // contain this one entirely, and this one would be redundant. Only a chunk
  // smaller than the overlap budget gets here (found by the property test).
  const text = (pieces: Piece[]) =>
    pieces
      .map((p) => p.text)
      .join("")
      .trim();
  if (tail.length > 0 && text(tail) === text(window)) {
    tail.splice(0, tail.findIndex((p) => p.text.trim()) + 1);
  }
  return tail;
}
