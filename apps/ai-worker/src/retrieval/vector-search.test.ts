import type { Embedder } from "@repo/ai-core";
import type { Database } from "@repo/db";
import { describe, expect, it } from "vitest";
import { searchByEmbedding, searchByVector } from "./vector-search.js";

// The checks below must fail BEFORE any API call or query: both of these throw if touched.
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

describe("searchByVector input checks", () => {
  it.each([0, -1, 2.5, 51])("rejects k=%s without spending an API call", async (k) => {
    await expect(searchByVector(noDb, noEmbedder, "q", { k })).rejects.toThrow(RangeError);
  });

  it("rejects an empty query without spending an API call", async () => {
    await expect(searchByVector(noDb, noEmbedder, "   ")).rejects.toThrow(/query/);
  });

  it("an empty sourceIds list means 'no sources': [] without querying", async () => {
    expect(await searchByEmbedding(noDb, [1], "m", { sourceIds: [] })).toEqual([]);
  });
});
