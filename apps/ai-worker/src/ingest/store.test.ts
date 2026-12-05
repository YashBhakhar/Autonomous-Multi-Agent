import { describe, expect, it } from "vitest";
import type { TextChunk } from "./chunk.js";
import { embeddingTitle, toChunkRows } from "./store.js";

const chunk = (index: number, headingPath: string[] = []): TextChunk => ({
  index,
  content: `content ${index}`,
  headingPath,
  tokenCount: 3,
});

describe("embeddingTitle (contextual chunk header)", () => {
  it("joins the document title and the heading path", () => {
    expect(embeddingTitle("RAG", chunk(0, ["Techniques", "Chunking"]))).toBe(
      "RAG > Techniques > Chunking",
    );
  });

  it("works with only one of them, and gives undefined for neither", () => {
    expect(embeddingTitle(null, chunk(0, ["Overview"]))).toBe("Overview");
    expect(embeddingTitle("RAG", chunk(0))).toBe("RAG");
    expect(embeddingTitle(null, chunk(0))).toBeUndefined();
    expect(embeddingTitle("  ", chunk(0))).toBeUndefined();
  });
});

describe("toChunkRows", () => {
  it("pairs chunk i with vector i and keeps the metadata", () => {
    const rows = toChunkRows("src-1", [chunk(0), chunk(1, ["A"])], [[0.1], [0.2]], "model-x");
    expect(rows).toEqual([
      {
        sourceId: "src-1",
        chunkIndex: 0,
        content: "content 0",
        headingPath: [],
        tokenCount: 3,
        embedding: [0.1],
        embeddingModel: "model-x",
      },
      {
        sourceId: "src-1",
        chunkIndex: 1,
        content: "content 1",
        headingPath: ["A"],
        tokenCount: 3,
        embedding: [0.2],
        embeddingModel: "model-x",
      },
    ]);
  });

  it("refuses a vector count that doesn't match (a misaligned insert would be silent)", () => {
    expect(() => toChunkRows("s", [chunk(0), chunk(1)], [[0.1]], "m")).toThrow(/2 chunks but 1/);
  });
});
