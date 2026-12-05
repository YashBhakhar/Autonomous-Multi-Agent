import { describe, expect, it } from "vitest";
import { formatDuration, hostname, isWebUrl, jobTiming } from "./format";
import { jobsHref, parseJobFilters } from "./job-filters";

describe("formatDuration", () => {
  it.each([
    [0, "0 ms"],
    [850, "850 ms"],
    [12_340, "12.3 s"],
    [59_949, "59.9 s"],
    [125_000, "2 min 05 s"],
    [3_720_000, "1 h 02 min"],
    [-120, "0 ms"], // clocks that disagree
  ])("%d ms → %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe("jobTiming", () => {
  const createdAt = "2026-11-24T10:00:00.000Z";

  it("is all null while queued", () => {
    expect(jobTiming({ createdAt, startedAt: null, finishedAt: null })).toEqual({
      queueMs: null,
      runMs: null,
      totalMs: null,
    });
  });

  it("has a queue time once running", () => {
    const t = jobTiming({ createdAt, startedAt: "2026-11-24T10:00:02.500Z", finishedAt: null });
    expect(t).toEqual({ queueMs: 2500, runMs: null, totalMs: null });
  });

  it("splits a finished job's total into queue + run", () => {
    const t = jobTiming({
      createdAt,
      startedAt: "2026-11-24T10:00:02.500Z",
      finishedAt: "2026-11-24T10:00:50.000Z",
    });
    expect(t).toEqual({ queueMs: 2500, runMs: 47_500, totalMs: 50_000 });
  });
});

describe("hostname / isWebUrl", () => {
  it("shows the host, or the text if it isn't a URL", () => {
    expect(hostname("https://en.wikipedia.org/wiki/RAG")).toBe("en.wikipedia.org");
    expect(hostname("not a url")).toBe("not a url");
  });

  it("only links http(s)", () => {
    expect(isWebUrl("https://example.com")).toBe(true);
    expect(isWebUrl("javascript:alert(1)")).toBe(false);
  });
});

describe("parseJobFilters", () => {
  it("reads status, q and cursor", () => {
    expect(parseJobFilters({ status: "failed", q: " pgvector ", cursor: "abc" })).toEqual({
      status: "failed",
      q: "pgvector",
      cursor: "abc",
    });
  });

  it("drops what it doesn't understand instead of failing the page", () => {
    expect(parseJobFilters({ status: "paused", q: "   ", cursor: "" })).toEqual({
      status: undefined,
      q: undefined,
      cursor: undefined,
    });
  });

  it("uses the first of repeated params, and caps q at the gateway's limit", () => {
    const f = parseJobFilters({ status: ["running", "failed"], q: "x".repeat(300) });
    expect(f.status).toBe("running");
    expect(f.q).toHaveLength(200);
  });
});

describe("jobsHref", () => {
  it("is plain /jobs without filters", () => {
    expect(jobsHref({})).toBe("/jobs");
  });

  it("encodes the filters into the query string", () => {
    expect(jobsHref({ status: "completed", q: "RAG & rerank" })).toBe(
      "/jobs?status=completed&q=RAG+%26+rerank",
    );
  });

  it("round-trips through parseJobFilters", () => {
    const filters = { status: "failed" as const, q: "a b", cursor: "WyIy" };
    const params = Object.fromEntries(new URL(jobsHref(filters), "http://x").searchParams);
    expect(parseJobFilters(params)).toEqual(filters);
  });
});
