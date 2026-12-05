import type { Report } from "@repo/shared-types";
import { describe, expect, it } from "vitest";
import { describeLocation, numberSources, passageUrl } from "./report";

const citation = (chunkId: number) => ({
  chunkId,
  url: "https://en.wikipedia.org/wiki/RAG",
  title: "RAG",
  section: `Section ${chunkId}`,
});
const finding = (...citations: number[]) => ({ text: "A point.", citations });

const report: Report = {
  summary: "A summary.",
  keyFindings: [finding(40), finding(44, 40)],
  opportunities: [],
  risks: [finding(52)],
  // The worker's order differs from the order of first use.
  citations: [citation(44), citation(52), citation(40), citation(99)],
};

describe("numberSources", () => {
  it("numbers sources by first use, and a reused source keeps its number", () => {
    const { sources, numberOf } = numberSources(report);
    expect(sources.map((s) => [s.n, s.citation.chunkId])).toEqual([
      [1, 40],
      [2, 44],
      [3, 52],
      [4, 99], // cited by no point: last
    ]);
    expect(numberOf(40)).toBe(1);
    expect(numberOf(7)).toBeUndefined();
  });
});

describe("describeLocation", () => {
  it("turns the Critic's path into words and an anchor", () => {
    expect(describeLocation("keyFindings[1]", report)).toEqual({
      label: "Key finding 2",
      anchor: "keyFindings-2",
    });
    expect(describeLocation("summary", report)).toEqual({ label: "Summary", anchor: "summary" });
    expect(describeLocation("risks", report)).toEqual({ label: "Risks" });
  });

  it("is lenient with what an LLM writes, and never links to a point that doesn't exist", () => {
    expect(describeLocation("keyFindings[0].text", report).anchor).toBe("keyFindings-1");
    expect(describeLocation("risks[3]", report)).toEqual({ label: "risks[3]" });
    expect(describeLocation("the second paragraph", report)).toEqual({
      label: "the second paragraph",
    });
  });
});

describe("passageUrl", () => {
  const url = "https://en.wikipedia.org/wiki/RAG";

  it("adds a text fragment with the passage's first words", () => {
    expect(passageUrl(url, "In healthcare, RAG has been studied as a way to ground outputs")).toBe(
      `${url}#:~:text=In%20healthcare%2C%20RAG%20has%20been%20studied%20as%20a`,
    );
  });

  it("stops before bracketed references, escapes dashes, and keeps an existing #fragment", () => {
    expect(passageUrl(`${url}#Uses`, "Large-scale retrieval is used widely.[8] More text")).toBe(
      `${url}#Uses:~:text=Large%2Dscale%20retrieval%20is%20used`,
    );
  });

  it("falls back to the plain URL when too few words would match", () => {
    expect(passageUrl(url, "RAG.[citation needed] Then more")).toBe(url);
  });
});
