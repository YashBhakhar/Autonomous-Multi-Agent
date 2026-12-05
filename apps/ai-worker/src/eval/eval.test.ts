import { describe, expect, it } from "vitest";
import type { TextChunk } from "../ingest/chunk.js";
import { buildCorpus, joinWithoutOverlap, mergeTinyChunks } from "./corpus.js";
import { EVAL_QUESTIONS } from "./eval-set.js";
import { answerRank, normalise, score } from "./metrics.js";

describe("metrics", () => {
  it("answerRank finds the phrase ignoring case and whitespace, 1-based", () => {
    const contents = ["nothing here", "The Inverse Cloze\n Task (ICT) helps", "ict again"];
    expect(answerRank(contents, "inverse cloze task (ICT)")).toBe(2);
    expect(answerRank(contents, "absent phrase")).toBeNull();
    expect(normalise("  A \n\n b ")).toBe("a b");
  });

  it("score: hit@k and MRR@k, computed by hand", () => {
    // ranks 1, 2, 5, 6 (beyond k), not found
    const s = score([1, 2, 5, 6, null], 5);
    expect(s.hitAtK).toBeCloseTo(3 / 5);
    expect(s.mrr).toBeCloseTo((1 + 0.5 + 0.2) / 5);
    expect(score([], 5)).toEqual({ hitAtK: 0, mrr: 0 });
  });
});

describe("eval set", () => {
  it("has 10 questions with unique ids and non-trivial answer phrases", () => {
    expect(EVAL_QUESTIONS).toHaveLength(10);
    expect(new Set(EVAL_QUESTIONS.map((q) => q.id)).size).toBe(10);
    for (const q of EVAL_QUESTIONS) expect(q.answer.length).toBeGreaterThan(5);
  });
});

const chunk = (index: number, headingPath: string[], content: string): TextChunk => ({
  index,
  content,
  headingPath,
  tokenCount: Math.ceil(content.length / 4),
});

describe("mergeTinyChunks", () => {
  const big = (n: number) => "x".repeat(n * 4); // n tokens

  it("merges a tiny chunk FORWARD into the same top-level section, keeping the shared path", () => {
    const result = mergeTinyChunks(
      [
        chunk(0, ["Improvements"], "Intro to improvements."), // 6 tokens: tiny
        chunk(1, ["Improvements", "Encoder"], big(100)),
        chunk(2, ["Challenges"], big(100)),
      ],
      200,
    );
    expect(result.map((c) => [c.index, c.headingPath])).toEqual([
      [0, ["Improvements"]],
      [1, ["Challenges"]],
    ]);
    expect(result[0]!.content).toBe(`Intro to improvements.\n\n${big(100)}`);
  });

  it("merges BACKWARD when the next chunk is in another top-level section", () => {
    const result = mergeTinyChunks(
      [
        chunk(0, ["A"], big(100)),
        chunk(1, ["A", "Tail"], "Short tail."),
        chunk(2, ["B"], big(100)),
      ],
      200,
    );
    expect(result.map((c) => c.headingPath)).toEqual([["A"], ["B"]]);
    expect(result[0]!.content.endsWith("Short tail.")).toBe(true);
  });

  it("leaves a tiny chunk alone when merging would exceed chunkTokens or cross sections", () => {
    const result = mergeTinyChunks(
      // 199 + "tiny" > 200 backward; forward crosses from A to B.
      [chunk(0, ["A"], big(199)), chunk(1, ["A"], "tiny"), chunk(2, ["B"], big(199))],
      200,
    );
    expect(result).toHaveLength(3);
  });

  it("writes the chunker's overlap only once when merging inside one section", () => {
    const overlap = "This sentence is the overlap.";
    expect(joinWithoutOverlap(`First part. ${overlap}`, `${overlap} Second part.`)).toBe(
      `First part. ${overlap} Second part.`,
    );
    // A coincidence of a few characters is not an overlap:
    expect(joinWithoutOverlap("ends with e", "e starts")).toBe("ends with e\n\ne starts");
  });
});

describe("buildCorpus", () => {
  const doc = {
    title: "Doc",
    text: "## Intro\n\nSome prose about retrieval.\n\n## References\n\n1. A cited paper.",
  };
  const base = { label: "t", chunkTokens: 800, overlapTokens: 100, mergeTiny: false };

  it("drops boilerplate sections when asked, and sets the embedding title", () => {
    expect(buildCorpus(doc, { ...base, skipBoilerplate: false })).toHaveLength(2);
    const skipped = buildCorpus(doc, { ...base, skipBoilerplate: true });
    expect(skipped.map((c) => [c.index, c.headingPath, c.title])).toEqual([
      [0, ["Intro"], "Doc > Intro"],
    ]);
  });
});
