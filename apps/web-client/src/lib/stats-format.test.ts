import { describe, expect, it } from "vitest";
import { formatCompact, formatPercent } from "./format";
import { parseStatsRange } from "./stats-range";

describe("formatPercent", () => {
  it("shows no data as a dash, never 0%", () => {
    expect(formatPercent(null)).toBe("—");
    expect(formatPercent(0)).toBe("0%");
  });

  it("doesn't round a little into nothing, or almost everything into all", () => {
    expect(formatPercent(0.004)).toBe("<1%");
    expect(formatPercent(0.996)).toBe(">99%");
    expect(formatPercent(1)).toBe("100%");
    expect(formatPercent(0.2257)).toBe("23%");
  });
});

describe("formatCompact", () => {
  it("shortens big numbers", () => {
    expect(formatCompact(950)).toBe("950");
    expect(formatCompact(17_563)).toBe("17.6K");
    expect(formatCompact(4_200_000)).toBe("4.2M");
  });
});

describe("parseStatsRange", () => {
  it("reads ?range=, and falls back to 7 days for anything else", () => {
    expect(parseStatsRange({ range: "30d" }).days).toBe(30);
    expect(parseStatsRange({ range: "all" }).days).toBeNull();
    expect(parseStatsRange({}).key).toBe("7d");
    expect(parseStatsRange({ range: "999d" }).key).toBe("7d");
    expect(parseStatsRange({ range: ["1d", "all"] }).key).toBe("1d");
  });
});
