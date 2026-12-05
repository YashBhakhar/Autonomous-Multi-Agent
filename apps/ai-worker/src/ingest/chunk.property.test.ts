import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { chunkText, estimateTokens } from "./chunk.js";
import type { TextChunk } from "./chunk.js";

// tiny sizes so every boundary type gets hit often
const sizes = fc.integer({ min: 4, max: 60 }).chain((chunkTokens) =>
  fc.record({
    chunkTokens: fc.constant(chunkTokens),
    overlapTokens: fc.integer({ min: 0, max: Math.floor(chunkTokens / 2) }),
  }),
);

function expectWellFormed(chunks: TextChunk[], chunkTokens: number) {
  chunks.forEach((chunk, i) => {
    expect(chunk.index).toBe(i);
    expect(chunk.content).not.toBe("");
    expect(chunk.content).toBe(chunk.content.trim());
    expect(chunk.tokenCount).toBe(estimateTokens(chunk.content));
    expect(chunk.tokenCount).toBeLessThanOrEqual(chunkTokens);
  });
}

// unique words (w0xab, w1x, ...) so each chunk matches exactly one place; the x stops w1x matching inside w12x
const separator = fc.constantFrom(" ", "  ", "\n", "\n\n", ". ", ", ", "; ", "! ", ".\n\n");
const prose = fc
  .array(fc.tuple(fc.stringMatching(/^[a-z]{0,4}$/), separator), { minLength: 1, maxLength: 150 })
  .map((words) => words.map(([letters, sep], i) => `w${i}x${letters}${sep}`).join(""));

describe("chunkText (properties)", () => {
  it("never loses text, keeps the order, and overlaps by at most overlapTokens", () => {
    fc.assert(
      fc.property(prose, sizes, (text, { chunkTokens, overlapTokens }) => {
        const chunks = chunkText(text, { chunkTokens, overlapTokens });
        expectWellFormed(chunks, chunkTokens);
        expect(chunks.length).toBeGreaterThan(0);

        const spans = chunks.map((c) => {
          const start = text.indexOf(c.content);
          expect(start, `chunk ${c.index} is not a slice of the text`).toBeGreaterThanOrEqual(0);
          return { start, end: start + c.content.length };
        });

        expect(text.slice(0, spans[0]!.start).trim()).toBe("");
        expect(text.slice(spans.at(-1)!.end).trim()).toBe("");

        for (let i = 1; i < spans.length; i++) {
          const prev = spans[i - 1]!;
          const next = spans[i]!;
          expect(next.start).toBeGreaterThan(prev.start);
          expect(next.end).toBeGreaterThan(prev.end);
          if (next.start >= prev.end) {
            expect(text.slice(prev.end, next.start).trim()).toBe("");
          } else {
            const shared = text.slice(next.start, prev.end).trim();
            expect(estimateTokens(shared)).toBeLessThanOrEqual(overlapTokens);
          }
        }
      }),
    );
  });

  it("is well-formed on ANY text: headings, code fences, giant words, Unicode", () => {
    const piece = fc.constantFrom(
      "word ",
      "a",
      " ",
      "\n",
      "\n\n",
      "# ",
      "## Heading\n",
      "```\n",
      ". ",
      ", ",
      "x".repeat(70), // forces the character split
      "é",
      "日本語",
      "🙂",
    );
    const text = fc.oneof(
      fc.array(piece, { maxLength: 80 }).map((p) => p.join("")),
      fc.string({ unit: "binary", maxLength: 400 }),
    );
    fc.assert(
      fc.property(text, sizes, (input, { chunkTokens, overlapTokens }) => {
        expectWellFormed(chunkText(input, { chunkTokens, overlapTokens }), chunkTokens);
      }),
    );
  });

  it("is deterministic: the same input always gives the same chunks", () => {
    fc.assert(
      fc.property(prose, sizes, (text, options) => {
        expect(chunkText(text, options)).toEqual(chunkText(text, options));
      }),
    );
  });
});
