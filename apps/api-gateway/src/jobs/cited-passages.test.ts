import { describe, expect, it } from "vitest";
import { citedChunkIds, inCitationOrder } from "./cited-passages.js";

const citation = (chunkId: number) => ({
  chunkId,
  url: "https://example.com/a",
  title: "A",
  section: "Intro",
});
const finding = (...citations: number[]) => ({ text: "A point with enough text.", citations });

const report = {
  summary: "A summary that is long enough to pass the forty character minimum.",
  keyFindings: [finding(44), finding(12, 44)],
  opportunities: [],
  risks: [finding(7)],
  citations: [citation(44), citation(12), citation(7)],
};

describe("citedChunkIds", () => {
  it("returns the report's citation ids, in its order", () => {
    expect(citedChunkIds(report)).toEqual([44, 12, 7]);
  });

  it("is empty for no result, and for the older { summary } shape", () => {
    expect(citedChunkIds(null)).toEqual([]);
    expect(citedChunkIds({ summary: "From before Phase 7.3, with no citations." })).toEqual([]);
  });

  it("is empty for a report whose findings cite an id it has no citation for", () => {
    // ReportSchema rejects it, so nothing is looked up from a broken report.
    expect(citedChunkIds({ ...report, citations: [citation(44)] })).toEqual([]);
  });
});

describe("inCitationOrder", () => {
  it("restores the citation order and leaves out chunks that no longer exist", () => {
    const rows = [
      { chunkId: 7, content: "seven" },
      { chunkId: 44, content: "forty-four" },
    ];
    expect(inCitationOrder([44, 12, 7], rows)).toEqual([
      { chunkId: 44, content: "forty-four" },
      { chunkId: 7, content: "seven" },
    ]);
  });
});
