import { describe, expect, it } from "vitest";
import { chunkText, estimateTokens } from "./chunk.js";
import type { TextChunk } from "./chunk.js";

/**
 * Numbered sentences make order and overlap checkable: each chunk's sentence
 * numbers must be consecutive, the next chunk must continue where this one
 * ended (repeating a few = overlap), and together they must cover everything.
 */
const sentence = (n: number) =>
  `Sentence ${String(n).padStart(3, "0")} explains one small fact about message queues.`;

/** `count` sentences, grouped into paragraphs of `perParagraph`. */
function numberedText(count: number, perParagraph = 5, first = 1): string {
  const paragraphs: string[] = [];
  for (let start = first; start < first + count; start += perParagraph) {
    const end = Math.min(start + perParagraph, first + count);
    const sentences = Array.from({ length: end - start }, (_, i) => sentence(start + i));
    paragraphs.push(sentences.join(" "));
  }
  return paragraphs.join("\n\n");
}

const numbers = (chunk: TextChunk) =>
  [...chunk.content.matchAll(/Sentence (\d{3})/g)].map((m) => Number(m[1]));

/** Sentences in the shared region between two consecutive chunks. */
function overlapOf(a: TextChunk, b: TextChunk): number[] {
  const inA = new Set(numbers(a));
  return numbers(b).filter((n) => inA.has(n));
}

/** The invariants every chunking must satisfy. */
function expectValidChunks(chunks: TextChunk[], chunkTokens: number) {
  chunks.forEach((c, i) => {
    expect(c.index).toBe(i);
    expect(c.content.trim()).not.toBe("");
    expect(c.content).toBe(c.content.trim());
    expect(c.tokenCount).toBeLessThanOrEqual(chunkTokens);
  });
}

describe("chunkText", () => {
  it("returns no chunks for empty or blank text", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("  \n\n \t ")).toEqual([]);
    expect(chunkText("## Only a heading\n\n### And another")).toEqual([]);
  });

  it("keeps a short text as one chunk", () => {
    const chunks = chunkText("A short note.");
    expect(chunks).toEqual([
      { index: 0, content: "A short note.", headingPath: [], tokenCount: 4 },
    ]);
  });

  describe("on 200 numbered sentences, 800/100 tokens", () => {
    const text = numberedText(200);
    const chunks = chunkText(text, { chunkTokens: 800, overlapTokens: 100 });

    it("produces several valid chunks", () => {
      expect(chunks.length).toBeGreaterThan(3);
      expectValidChunks(chunks, 800);
    });

    it("keeps the order: consecutive sentences inside each chunk", () => {
      for (const chunk of chunks) {
        const ns = numbers(chunk);
        expect(ns).toEqual(Array.from({ length: ns.length }, (_, i) => ns[0]! + i));
      }
    });

    it("covers every sentence, first to last, with no gaps", () => {
      expect(numbers(chunks[0]!)[0]).toBe(1);
      expect(numbers(chunks.at(-1)!).at(-1)).toBe(200);
      for (let i = 1; i < chunks.length; i++) {
        const prevLast = numbers(chunks[i - 1]!).at(-1)!;
        const first = numbers(chunks[i]!)[0]!;
        expect(first).toBeLessThanOrEqual(prevLast + 1); // no gap
        expect(first).toBeGreaterThan(numbers(chunks[i - 1]!)[0]!); // and moving forward
      }
    });

    it("overlaps consecutive chunks by whole sentences, within the budget", () => {
      for (let i = 1; i < chunks.length; i++) {
        const [prev, next] = [chunks[i - 1]!, chunks[i]!];
        const shared = overlapOf(prev, next);
        expect(shared.length).toBeGreaterThan(0);
        // The overlap is a prefix of the next chunk AND a suffix of the previous
        // one (it may span a paragraph break, so compare ignoring whitespace).
        const flat = (s: string) => s.replace(/\s+/g, " ");
        const sharedText = shared.map(sentence).join(" ");
        expect(flat(next.content).startsWith(sharedText)).toBe(true);
        expect(flat(prev.content).endsWith(sharedText)).toBe(true);
        expect(estimateTokens(sharedText)).toBeLessThanOrEqual(100);
      }
    });
  });

  it("still overlaps when paragraphs are bigger than the overlap budget (real prose)", () => {
    // 15 sentences per paragraph ≈ 260 tokens: no WHOLE paragraph fits in 100
    // tokens of overlap, so the overlap must come from the last sentences.
    const text = numberedText(200, 15);
    const chunks = chunkText(text, { chunkTokens: 800, overlapTokens: 100 });
    expectValidChunks(chunks, 800);
    for (let i = 1; i < chunks.length; i++) {
      const shared = overlapOf(chunks[i - 1]!, chunks[i]!);
      expect(shared.length).toBeGreaterThan(0);
      expect(chunks[i]!.content).toMatch(/^Sentence \d{3}/); // starts at a sentence
      expect(estimateTokens(shared.map(sentence).join(" "))).toBeLessThanOrEqual(100);
    }
  });

  it("keeps the overlap when the next paragraph almost fills a chunk on its own", () => {
    // 13 sentences ≈ 193 tokens per paragraph, chunks of 200: the 25-token
    // overlap + a whole paragraph would not fit, so the paragraph must be cut.
    const text = numberedText(78, 13);
    expect(estimateTokens(text.split("\n\n")[0]!)).toBeGreaterThan(200 - 25);
    const chunks = chunkText(text, { chunkTokens: 200, overlapTokens: 25 });
    expectValidChunks(chunks, 200);
    for (let i = 1; i < chunks.length; i++) {
      expect(overlapOf(chunks[i - 1]!, chunks[i]!).length).toBeGreaterThan(0);
    }
  });

  it("has no overlap when overlapTokens is 0, and the chunks rebuild the text", () => {
    const text = numberedText(120);
    const chunks = chunkText(text, { chunkTokens: 300, overlapTokens: 0 });
    expectValidChunks(chunks, 300);
    for (let i = 1; i < chunks.length; i++) {
      expect(overlapOf(chunks[i - 1]!, chunks[i]!)).toEqual([]);
    }
    const strip = (s: string) => s.replace(/\s+/g, "");
    expect(strip(chunks.map((c) => c.content).join(""))).toBe(strip(text));
  });

  it("prefers paragraph boundaries: small paragraphs are never cut", () => {
    // 10 paragraphs of ~150 tokens: each chunk should hold whole paragraphs.
    const text = numberedText(80, 8);
    const paragraphs = text.split("\n\n");
    const chunks = chunkText(text, { chunkTokens: 400, overlapTokens: 0 });
    for (const chunk of chunks) {
      for (const block of chunk.content.split("\n\n")) expect(paragraphs).toContain(block);
    }
  });

  it("splits a paragraph larger than a chunk at sentence ends, not mid-sentence", () => {
    const text = numberedText(60, 60); // ONE paragraph, ~1000 tokens
    const chunks = chunkText(text, { chunkTokens: 200, overlapTokens: 30 });
    expect(chunks.length).toBeGreaterThan(4);
    expectValidChunks(chunks, 200);
    for (const chunk of chunks) {
      expect(chunk.content).toMatch(/^Sentence \d{3}/);
      expect(chunk.content).toMatch(/queues\.$/);
    }
  });

  it("hard-splits text with no boundaries at all (a long token), still within budget", () => {
    const blob = "x".repeat(5_000); // ~1250 tokens, no spaces or newlines
    const chunks = chunkText(blob, { chunkTokens: 300, overlapTokens: 0 });
    expectValidChunks(chunks, 300);
    expect(chunks.map((c) => c.content).join("")).toBe(blob);
  });

  it("uses a custom token counter", () => {
    const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
    const text = numberedText(40); // 9 words per sentence
    const chunks = chunkText(text, { chunkTokens: 50, overlapTokens: 10, countTokens: words });
    expectValidChunks(chunks, 50);
    for (const c of chunks) expect(words(c.content)).toBeLessThanOrEqual(50);
  });

  it.each([
    [{ chunkTokens: 0 }],
    [{ chunkTokens: 100, overlapTokens: 100 }],
    [{ chunkTokens: 100, overlapTokens: -1 }],
  ])("rejects invalid options %j", (options) => {
    expect(() => chunkText("text", options)).toThrow(RangeError);
  });
});

describe("chunkText: headings as metadata", () => {
  const doc = [
    "Intro before any heading.",
    "## Overview",
    "Overview text.",
    "## Types",
    "### Basic",
    "Basic text.",
    "### Blind",
    "Blind text.",
    "#### Timing",
    "Timing text.",
    "## Prevention",
    "Prevention text.",
    "# Appendix",
    "Appendix text.",
  ].join("\n\n");
  const chunks = chunkText(doc);

  it("records the heading path of every chunk, like a folder path", () => {
    expect(chunks.map((c) => [c.content, c.headingPath])).toEqual([
      ["Intro before any heading.", []],
      ["Overview text.", ["Overview"]],
      // "## Types" has no text of its own: no chunk, but it stays in the path.
      ["Basic text.", ["Types", "Basic"]],
      ["Blind text.", ["Types", "Blind"]], // a sibling REPLACES Basic
      ["Timing text.", ["Types", "Blind", "Timing"]],
      ["Prevention text.", ["Prevention"]], // back up two levels
      ["Appendix text.", ["Appendix"]], // a higher level resets everything
    ]);
  });

  it("never mixes two sections in one chunk, and never overlaps across a heading", () => {
    const text = ["## First", numberedText(60, 5, 1), "## Second", numberedText(60, 5, 101)].join(
      "\n\n",
    );
    const result = chunkText(text, { chunkTokens: 300, overlapTokens: 50 });
    expectValidChunks(result, 300);
    for (const c of result) {
      const ns = numbers(c);
      const inFirst = ns.every((n) => n <= 60);
      const inSecond = ns.every((n) => n >= 101);
      expect(inFirst || inSecond).toBe(true);
      expect(c.headingPath).toEqual([inFirst ? "First" : "Second"]);
      expect(c.content).not.toMatch(/^#/m); // heading lines are metadata, not content
    }
    const boundary = result.findIndex((c) => c.headingPath[0] === "Second");
    expect(overlapOf(result[boundary - 1]!, result[boundary]!)).toEqual([]);
  });

  it("does not treat a '# comment' inside a ``` code fence as a heading", () => {
    const text = [
      "## Cache busting",
      "Put a version in the file name:",
      "```\n# version in filename\nbundle.v123.js\n\n# version in query\nbundle.js?v=123\n```",
      "Either works.",
      "## See also",
      "The spec.",
    ].join("\n\n");
    const result = chunkText(text);
    expect(result.map((c) => c.headingPath)).toEqual([["Cache busting"], ["See also"]]);
    expect(result[0]!.content).toContain("# version in filename\nbundle.v123.js");
  });

  it("does not treat '#' without a space, or mid-line, as a heading", () => {
    const result = chunkText("#hashtag stays\n\nIssue #42 stays too.");
    expect(result).toHaveLength(1);
    expect(result[0]!.headingPath).toEqual([]);
    expect(result[0]!.content).toBe("#hashtag stays\n\nIssue #42 stays too.");
  });
});

/*
 * Regression tests (10.1): the smallest inputs fast-check found for two bugs
 * (chunk.property.test.ts), pinned so they're checked on every run, whatever
 * the random seed. Tiny sizes make them small; at 800/100 the same thing
 * happened more rarely.
 */
describe("chunkText regressions found by property tests", () => {
  it("doesn't close a chunk on blanks alone (it duplicated the previous chunk's end)", () => {
    // The two spaces after "w1xa" become a " " piece. It counted as new
    // content, so a chunk of just the overlap was emitted: [..., "w1xa", ...].
    const chunks = chunkText("w0x; w1xa  w2xaa ", { chunkTokens: 4, overlapTokens: 2 });
    expect(chunks.map((c) => c.content)).toEqual(["w0x; w1xa", "w2xaa"]);
  });

  it("never carries a whole chunk as overlap (it made that chunk redundant)", () => {
    // "w2x," was smaller than the overlap budget, so the next chunk started
    // with all of it: ["w2x,", "w2x, w3xaa"], the first inside the second.
    const chunks = chunkText("w0x w1xa  w2x, w3xaa ", { chunkTokens: 5, overlapTokens: 2 });
    expect(chunks.map((c) => c.content)).toEqual(["w0x w1xa", "w2x,", "w3xaa"]);
    const again = chunkText("w0xa  w1xa w2xa, ", { chunkTokens: 4, overlapTokens: 2 });
    expect(again.map((c) => c.content)).toEqual(["w0xa", "w1xa", "w2xa,"]);
  });
});
