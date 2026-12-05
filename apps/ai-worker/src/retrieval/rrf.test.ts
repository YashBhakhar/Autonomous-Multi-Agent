import { describe, expect, it } from "vitest";
import { RRF_K, reciprocalRankFusion } from "./rrf.js";

const id = (x: { id: number }) => x.id;
const items = (...ids: number[]) => ids.map((n) => ({ id: n }));
const fuse = (...lists: number[][]) =>
  reciprocalRankFusion(
    lists.map((l) => items(...l)),
    id,
  );

describe("reciprocalRankFusion", () => {
  it("scores Σ 1/(60 + rank), computed by hand", () => {
    // vector: 1, 2, 3   keyword: 3, 4
    const result = fuse([1, 2, 3], [3, 4]);
    expect(result.map((f) => f.item.id)).toEqual([3, 1, 2, 4]);
    expect(result[0]!.score).toBeCloseTo(1 / 63 + 1 / 61, 12); // in both lists
    expect(result[1]!.score).toBeCloseTo(1 / 61, 12);
    expect(result.map((f) => f.ranks)).toEqual([
      [3, 1],
      [1, null],
      [2, null],
      [null, 2],
    ]);
  });

  it("puts agreement first: #3 in both lists beats #1 in one", () => {
    const [top] = fuse([9, 8, 7], [6, 5, 7]);
    expect(top!.item.id).toBe(7);
  });

  it("uses k = 60 by default; a small k lets a single #1 dominate instead", () => {
    expect(RRF_K).toBe(60);
    // 7 is #3 in both lists; 1 is #1 in the first only.
    const lists = [items(1, 8, 7), items(6, 5, 7)];
    // k = 60: 2/63 = 0.032 > 1/61 = 0.016 → agreement wins.
    expect(reciprocalRankFusion(lists, id)[0]!.item.id).toBe(7);
    // k = 0 (plain 1/rank): 2/3 = 0.67 < 1/1 = 1 → the single #1 wins.
    expect(reciprocalRankFusion(lists, id, 0)[0]!.item.id).toBe(1);
  });

  it("breaks score ties by the better single rank, then by input order", () => {
    // 2 and 4 are both rank 2 in one list: same score, same best rank → input order.
    const result = fuse([1, 2], [3, 4]);
    expect(result.map((f) => f.item.id)).toEqual([1, 3, 2, 4]);
  });

  it("handles empty lists (e.g. no keyword match): the other list's order is kept", () => {
    expect(fuse([5, 6, 7], []).map((f) => f.item.id)).toEqual([5, 6, 7]);
    expect(fuse([], [])).toEqual([]);
  });

  it("counts a duplicate inside one list once, at its best rank", () => {
    const [only] = fuse([1, 1]);
    expect(only!.score).toBeCloseTo(1 / 61, 12);
    expect(only!.ranks).toEqual([1]);
  });
});
