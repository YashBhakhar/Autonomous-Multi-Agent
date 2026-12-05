import type { Embedder } from "@repo/ai-core";
import type { Database } from "@repo/db";
import { describe, expect, it } from "vitest";
import { searchHybrid } from "./hybrid-search.js";
import { searchByKeyword } from "./keyword-search.js";

// Bad input must fail BEFORE any API call or query: both of these throw if touched.
const noEmbedder: Embedder = {
  model: "m",
  embedDocuments: () => Promise.reject(new Error("embedder called")),
  embedQuery: () => Promise.reject(new Error("embedder called")),
  embedQueries: () => Promise.reject(new Error("embedder called")),
};
const noDb = new Proxy({} as Database, {
  get: () => {
    throw new Error("database called");
  },
});

describe("hybrid and keyword search input checks", () => {
  it.each([0, 51, 1.5])("searchHybrid rejects k=%s without spending an API call", async (k) => {
    await expect(searchHybrid(noDb, noEmbedder, "q", { k })).rejects.toThrow(RangeError);
  });

  it("searchHybrid rejects an empty query without spending an API call", async () => {
    await expect(searchHybrid(noDb, noEmbedder, " ")).rejects.toThrow(/query/);
  });

  it("searchByKeyword rejects an empty query and returns [] for sourceIds: []", async () => {
    await expect(searchByKeyword(noDb, "")).rejects.toThrow(/query/);
    expect(await searchByKeyword(noDb, "rag", { sourceIds: [] })).toEqual([]);
  });
});
