import type { Report } from "@repo/shared-types";
import { describe, expect, it, vi } from "vitest";
import { createCacheWriter } from "./cache-writer.js";
import type { CacheCandidate } from "./cache-writer.js";

// What may be cached (cacheSkipReason) is tested in @repo/shared-types. Here:
// what the writer DOES with that decision. The semantic half (a Postgres
// UPDATE) is checked live by the 8.2 end-to-end run, not mocked here.
const report: Report = {
  summary: "x".repeat(40),
  keyFindings: [{ text: "RAG retrieves documents first.", citations: [1] }],
  opportunities: [],
  risks: [],
  citations: [{ chunkId: 1, url: "https://example.com", title: null, section: "" }],
  review: { verdict: "passed", drafts: 1, chosenDraft: 1, openIssues: [] },
};
const KEY = "a".repeat(64);
const JOB = "11111111-1111-4111-8111-111111111111";
const candidate = (overrides: Partial<CacheCandidate> = {}): CacheCandidate => ({
  jobId: JOB,
  cacheKey: KEY,
  report,
  query: "what is rag",
  url: null,
  sourceId: null,
  ...overrides,
});
const quiet = { info: () => undefined, warn: () => undefined };

describe("createCacheWriter (exact half)", () => {
  it("writes the job id with a TTL, in one SET ... EX", async () => {
    const set = vi.fn().mockResolvedValue("OK");
    await createCacheWriter({ redis: { set }, ttlSeconds: 86_400, log: quiet })(candidate());
    expect(set).toHaveBeenCalledWith(`cache:exact:${KEY}`, JOB, "EX", 86_400);
  });

  it("writes nothing when the report must not be cached (e.g. a demo run)", async () => {
    const set = vi.fn();
    const write = createCacheWriter({ redis: { set }, ttlSeconds: 60, log: quiet });
    await write(candidate({ query: "what is rag [demo:weak-draft]" }));
    expect(set).not.toHaveBeenCalled();
  });

  it("skips the exact entry for a job without a cache key (pre-8.1)", async () => {
    const set = vi.fn();
    await createCacheWriter({ redis: { set }, ttlSeconds: 60, log: quiet })(
      candidate({ cacheKey: null }),
    );
    expect(set).not.toHaveBeenCalled();
  });

  it("never throws: a Redis error only means 'not cached'", async () => {
    const set = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const warn = vi.fn();
    const write = createCacheWriter({ redis: { set }, ttlSeconds: 60, log: { ...quiet, warn } });
    await expect(write(candidate())).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });
});
