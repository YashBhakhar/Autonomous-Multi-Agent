import { describe, expect, it } from "vitest";
import { exactCacheKey } from "./cache-key.js";

// The normalisers themselves are tested in @repo/shared-types (cache.test.ts).
describe("exactCacheKey", () => {
  const url = "https://example.com/article";

  it("is a 64-character hex sha256", () => {
    expect(exactCacheKey({ query: "what is rag" })).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is the same for inputs that normalise the same", () => {
    expect(exactCacheKey({ query: "What is RAG?", url: `${url}#top` })).toBe(
      exactCacheKey({ query: "what is rag", url }),
    );
  });

  it("differs when the URL differs, or is missing", () => {
    const withUrl = exactCacheKey({ query: "what is rag", url });
    expect(exactCacheKey({ query: "what is rag" })).not.toBe(withUrl);
    expect(exactCacheKey({ query: "what is rag", url: `${url}-2` })).not.toBe(withUrl);
  });

  it("can't be faked by moving text between the query and the URL", () => {
    // A query that imitates the JSON of a query + URL pair: JSON.stringify
    // escapes its quotes, so it still hashes to a different key.
    expect(exactCacheKey({ query: "abc", url: "https://x.com/" })).not.toBe(
      exactCacheKey({ query: 'abc","https://x.com/' }),
    );
  });
});
