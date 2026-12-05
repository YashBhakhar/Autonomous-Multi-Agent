import { StatsSchema } from "@repo/shared-types";
import { describe, expect, it } from "vitest";
import { StatsQuerySchema, buildStats, failureReason, groupFailures, ratio } from "./stats.js";

describe("failureReason", () => {
  it("keeps the category the worker writes before the colon", () => {
    expect(failureReason("LLM rate_limited 429: Rate limit reached for model …")).toBe(
      "LLM rate_limited 429",
    );
    expect(failureReason("Source not_found: https://example.com/a returned 404")).toBe(
      "Source not_found",
    );
    expect(failureReason("Simulated researcher failure (attempt 3/3)")).toBe(
      "Simulated researcher failure",
    );
  });

  it("handles empty and very long errors", () => {
    expect(failureReason(null)).toBe("Unknown");
    expect(failureReason("  ")).toBe("Unknown");
    expect(failureReason("x".repeat(100))).toHaveLength(60);
  });
});

describe("groupFailures", () => {
  it("merges errors of the same category and folds the tail into Other", () => {
    const rows = [
      { error: "LLM rate_limited 429: a", count: "2" },
      { error: "LLM rate_limited 429: b", count: "1" },
      { error: "Source not_found: x", count: "2" },
      { error: "A: 1", count: "1" },
      { error: "B: 1", count: "1" },
    ];
    expect(groupFailures(rows, 3)).toEqual([
      { reason: "LLM rate_limited 429", count: 3 },
      { reason: "Source not_found", count: 2 },
      { reason: "Other", count: 2 },
    ]);
  });
});

describe("ratio", () => {
  it("is null with nothing to divide by: no data is not 0 %", () => {
    expect(ratio(0, 0)).toBeNull();
    expect(ratio(1, 4)).toBe(0.25);
  });
});

describe("buildStats", () => {
  // As node-postgres returns them: counts and sums as strings, dates as Dates.
  const overview = {
    generated_at: new Date("2026-11-25T10:00:00Z"),
    total: "10",
    completed: "7",
    failed: "1",
    in_progress: "2",
    oldest_in_progress_at: new Date("2026-11-17T08:00:00Z"),
    exact_hits: "1",
    semantic_hits: "2",
    misses: "5",
    bypassed: "1",
    skipped: "0",
    untracked: "1",
    prompt_tokens: "30000",
    completion_tokens: "6000",
    tokens_saved: "12000",
    finished_runs: "5",
    queue_p50_ms: 120.5,
    run_answer_p50_ms: 45000,
    run_answer_p95_ms: 90000,
    cache_answer_p50_ms: null,
  };

  it("computes the rates from the counts, and parses every value", () => {
    const stats = buildStats({ days: 7, overview, steps: [], usage: [], failures: [] });
    expect(stats.generatedAt).toBe("2026-11-25T10:00:00.000Z");
    expect(stats.jobs.oldestInProgressAt).toBe("2026-11-17T08:00:00.000Z");
    // 3 hits of 8 lookups: bypassed and untracked jobs didn't look.
    expect(stats.cache.hitRate).toBe(3 / 8);
    expect(stats.tokens).toEqual({
      prompt: 30000,
      completion: 6000,
      spent: 36000,
      saved: 12000,
      savedShare: 12000 / 48000,
    });
    // 1 failure of 5 finished runs (cache hits can't fail: not counted).
    expect(stats.failures.rate).toBe(0.2);
    expect(stats.latency).toEqual({
      queueP50Ms: 120.5,
      runAnswerP50Ms: 45000,
      runAnswerP95Ms: 90000,
      cacheAnswerP50Ms: null,
    });
  });

  it("orders steps as the pipeline runs, and merges in their tokens", () => {
    const stats = buildStats({
      days: null,
      overview,
      steps: [
        { step: "critic", passes: "3", avg_ms: "2500", p50_ms: 2400, p95_ms: 3000, max_ms: 3100 },
        {
          step: "researcher",
          passes: "2",
          avg_ms: "7000",
          p50_ms: 7000,
          p95_ms: 9000,
          max_ms: 9200,
        },
        { step: "fetch", passes: "1", avg_ms: "10", p50_ms: 10, p95_ms: 10, max_ms: 10 },
      ],
      usage: [
        { step: "critic", tokens: "9000" },
        { step: "analyst", tokens: "500" }, // its only pass failed: tokens, no duration
      ],
      failures: [],
    });
    expect(stats.steps.map((s) => [s.step, s.passes, s.tokens])).toEqual([
      ["researcher", 2, 0],
      ["analyst", 0, 500],
      ["critic", 3, 9000],
      ["fetch", 1, 0],
    ]);
    expect(stats.steps[1]!.p50Ms).toBeNull();
  });

  it("an empty window: zeros and nulls, no NaN", () => {
    const stats = buildStats({
      days: 1,
      overview: { generated_at: new Date(), total: "0", prompt_tokens: "0" },
      steps: [],
      usage: [],
      failures: [],
    });
    expect(stats.cache.hitRate).toBeNull();
    expect(stats.failures.rate).toBeNull();
    expect(stats.tokens.savedShare).toBeNull();
    expect(JSON.stringify(stats)).not.toContain("NaN");
  });

  /*
   * CONTRACT test (10.1): the web client runs StatsSchema.parse() on this
   * response, and a parse error is a crashed /stats page. TypeScript can't
   * catch a mismatch: the schema adds runtime rules the type doesn't have
   * (rates within 0..1, whole non-negative counts, nullable vs absent).
   * So every shape buildStats produces must pass the schema the page uses.
   */
  it("produces what the web client's StatsSchema accepts, full or empty", () => {
    const full = buildStats({
      days: 7,
      overview,
      steps: [
        { step: "critic", passes: "3", avg_ms: "2500", p50_ms: 2400, p95_ms: 3000, max_ms: 3100 },
      ],
      usage: [{ step: "analyst", tokens: "500" }],
      failures: [{ error: "LLM rate_limited 429: slow down", count: "1" }],
    });
    const empty = buildStats({
      days: null,
      overview: { generated_at: new Date() },
      steps: [],
      usage: [],
      failures: [],
    });
    for (const stats of [full, empty]) {
      const parsed = StatsSchema.safeParse(stats);
      expect(parsed.error?.issues ?? []).toEqual([]);
      expect(parsed.data).toEqual(stats); // nothing stripped or rewritten
    }
  });
});

describe("StatsQuerySchema", () => {
  it("accepts a positive whole number of days, or none (all time)", () => {
    expect(StatsQuerySchema.parse({ days: "7" })).toEqual({ days: 7 });
    expect(StatsQuerySchema.parse({})).toEqual({});
    for (const days of ["0", "-1", "1.5", "abc", "99999"]) {
      expect(StatsQuerySchema.safeParse({ days }).success).toBe(false);
    }
  });
});
