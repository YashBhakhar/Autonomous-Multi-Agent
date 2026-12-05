import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { reciprocalRankFusion } from "./rrf.js";

/*
 * Property-based tests for RRF (Phase 10.1). rrf.test.ts checks scores
 * computed by hand for a few lists; these check the definition itself on
 * random lists: 1 to 4 lists (vector, keyword, ...), ids that repeat across
 * AND inside lists, empty lists, and any k.
 */

const lists = fc.array(fc.array(fc.integer({ min: 0, max: 15 }), { maxLength: 12 }), {
  minLength: 1,
  maxLength: 4,
});
const k = fc.integer({ min: 0, max: 100 });

describe("reciprocalRankFusion (properties)", () => {
  it("matches the definition: score = Σ 1/(k + rank), each item once, best first", () => {
    fc.assert(
      fc.property(lists, k, (input, k) => {
        const fused = reciprocalRankFusion(input, (id) => id, k);

        // Every item of every list, exactly once.
        const ids = fused.map((f) => f.item);
        expect(new Set(ids).size).toBe(ids.length);
        expect(new Set(ids)).toEqual(new Set(input.flat()));

        for (const f of fused) {
          // Its rank in each list: first position (1-based), or null if absent.
          const ranks = input.map((list) => {
            const i = list.indexOf(f.item);
            return i === -1 ? null : i + 1;
          });
          expect(f.ranks).toEqual(ranks);
          const score = ranks.reduce<number>((sum, r) => (r === null ? sum : sum + 1 / (k + r)), 0);
          expect(f.score).toBeCloseTo(score, 12);
        }

        // Sorted by score, highest first.
        for (let i = 1; i < fused.length; i++) {
          expect(fused[i - 1]!.score).toBeGreaterThanOrEqual(fused[i]!.score);
        }
      }),
    );
  });

  it("never ranks an item below one it beats in EVERY list", () => {
    // If a is ahead of b in each list that has b (and a is in all of those
    // lists), no fusion should flip them: that's what "fusing" must respect.
    fc.assert(
      fc.property(lists, k, (input, k) => {
        const fused = reciprocalRankFusion(input, (id) => id, k);
        const position = new Map(fused.map((f, i) => [f.item, i]));
        for (const a of fused) {
          for (const b of fused) {
            const dominates =
              a !== b &&
              a.ranks.every((ra, l) => {
                const rb = b.ranks[l] ?? null;
                return rb === null || (ra !== null && ra < rb);
              });
            if (dominates) expect(position.get(a.item)!).toBeLessThan(position.get(b.item)!);
          }
        }
      }),
    );
  });
});
