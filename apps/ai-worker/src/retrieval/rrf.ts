/*
 * RECIPROCAL RANK FUSION (Cormack, Clarke & Büttcher, 2009)
 *
 * Merges ranked lists whose SCORES can't be compared: a cosine distance of
 * 0.3 and a ts_rank_cd of 0.1 aren't on the same scale, and their ranges
 * change per query. RRF ignores scores and uses only each item's RANK:
 *
 *     score(item) = Σ over lists containing it   1 / (k + rank)
 *
 * With k = 60:  rank 1 → 1/61 = 0.0164   rank 2 → 0.0161   rank 10 → 0.0143
 * The constant flattens the curve, so being in BOTH lists (two terms) beats
 * being first in only one: #3 in each (2/63 = 0.0317) > #1 in one (0.0164).
 * Agreement between independent methods is the signal. 60 is the value from
 * the paper, and works well without tuning.
 */

export const RRF_K = 60;

export interface Fused<T> {
  item: T;
  score: number;
  /** 1-based rank in each input list, null where the item is absent. */
  ranks: Array<number | null>;
}

/** Fuses ranked lists of items identified by `key`. Best first. */
export function reciprocalRankFusion<T>(
  lists: T[][],
  key: (item: T) => string | number,
  k: number = RRF_K,
): Fused<T>[] {
  const fused = new Map<string | number, Fused<T>>();
  lists.forEach((list, l) => {
    list.forEach((item, i) => {
      const id = key(item);
      let entry = fused.get(id);
      if (!entry) {
        entry = { item, score: 0, ranks: lists.map(() => null) };
        fused.set(id, entry);
      }
      if (entry.ranks[l] !== null) return; // a duplicate in one list counts once (its best rank)
      entry.ranks[l] = i + 1;
      entry.score += 1 / (k + i + 1);
    });
  });
  const bestRank = (f: Fused<T>) => Math.min(...f.ranks.map((r) => r ?? Infinity));
  // Ties (e.g. #2 in one list vs #2 in the other) → the better single rank, then input order.
  return [...fused.values()].sort((a, b) => b.score - a.score || bestRank(a) - bestRank(b));
}
