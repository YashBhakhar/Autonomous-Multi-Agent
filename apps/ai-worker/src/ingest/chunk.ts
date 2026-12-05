export interface TextChunk {
  index: number;
  content: string;
  // outermost first, [] before the first heading
  headingPath: string[];
  tokenCount: number;
}

export interface ChunkOptions {
  chunkTokens?: number;
  overlapTokens?: number;
  countTokens?: (text: string) => number;
}

export const CHUNK_DEFAULTS = { chunkTokens: 800, overlapTokens: 100 } as const;

// ~4 chars/token. gemini measures 2.7-4.7 on real pages, so an 800 chunk stays under its 2048 limit
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// biggest boundary first. lookbehinds keep the separator on the left piece, so join("") is lossless
const SEPARATORS: RegExp[] = [
  /(?<=\n\n)/,
  /(?<=\n)/,
  /(?<=[.!?]["')\]]?\s)/, // sentences
  /(?<=[;:,]\s)/,
  /(?<=\s)/,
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

  // leave room so carried overlap + any one piece always fits in a chunk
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

interface Section {
  headingPath: string[];
  body: string;
}

// "# comment" inside a ``` fence is code, not a heading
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
    flush();
    const level = match[1]!.length;
    while (stack.length > 0 && stack.at(-1)!.level >= level) stack.pop();
    stack.push({ level, title: match[2]!.trim() });
  }
  flush();
  return sections;
}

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
    else pieces.push(...splitRecursive(part, max, count, level + 1));
  }
  return pieces;
}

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

function mergePieces(
  pieces: string[],
  max: number,
  overlap: number,
  count: (t: string) => number,
): string[] {
  const chunks: string[] = [];
  let window: Piece[] = [];
  let windowTokens = 0;
  let fresh = 0; // non-blank pieces since the last close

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
      while (window.length > 0 && windowTokens + tokens > max) {
        windowTokens -= window.shift()!.tokens;
      }
    }
    window.push({ text, tokens });
    windowTokens += tokens;
    // whitespace-only pieces don't count, or a chunk of overlap + blanks would duplicate the previous one
    if (text.trim()) fresh++;
  }
  // otherwise the window is just overlap, already in the previous chunk
  if (fresh > 0) close();
  return chunks;
}

// a piece too big to carry whole (most real paragraphs) is re-split so its last sentences carry over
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
    break; // overlap must be contiguous
  }
  // overlap equal to the whole chunk would make this chunk redundant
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
