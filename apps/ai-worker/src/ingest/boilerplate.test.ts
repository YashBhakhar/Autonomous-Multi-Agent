import { describe, expect, it } from "vitest";
import { isBoilerplate, withoutBoilerplate } from "./boilerplate.js";
import type { TextChunk } from "./chunk.js";

const chunk = (index: number, headingPath: string[]): TextChunk => ({
  index,
  content: `chunk ${index}`,
  headingPath,
  tokenCount: 2,
});

describe("boilerplate sections", () => {
  it("recognises reference-style top-level sections, case-insensitively", () => {
    expect(isBoilerplate(chunk(0, ["References"]))).toBe(true);
    expect(isBoilerplate(chunk(0, ["See also"]))).toBe(true);
    expect(isBoilerplate(chunk(0, ["EXTERNAL LINKS", "Official"]))).toBe(true);
  });

  it("keeps prose, including sections that only MENTION references", () => {
    expect(isBoilerplate(chunk(0, []))).toBe(false); // the intro
    expect(isBoilerplate(chunk(0, ["Challenges"]))).toBe(false);
    expect(isBoilerplate(chunk(0, ["Process", "References"]))).toBe(false); // only top-level counts
    expect(isBoilerplate(chunk(0, ["References to prior work"]))).toBe(false);
  });

  it("drops them and renumbers the rest without gaps", () => {
    const result = withoutBoilerplate([
      chunk(0, []),
      chunk(1, ["References"]),
      chunk(2, ["Challenges"]),
      chunk(3, ["See also"]),
    ]);
    expect(result.map((c) => [c.index, c.content])).toEqual([
      [0, "chunk 0"],
      [1, "chunk 2"],
    ]);
  });
});
