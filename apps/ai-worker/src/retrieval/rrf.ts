// reciprocal rank fusion (Cormack et al., 2009): score = Σ 1 / (k + rank), ranks only since the scores aren't comparable.
// k = 60 is the paper's value; it flattens the curve so #3 in both lists beats #1 in one.
export const RRF_K = 60;

export interface Fused<T> {
  item: T;
  score: number;
  ranks: Array<number | null>;
}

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
      if (entry.ranks[l] !== null) return; // a duplicate in one list counts once, at its best rank
      entry.ranks[l] = i + 1;
      entry.score += 1 / (k + i + 1);
    });
  });
  const bestRank = (f: Fused<T>) => Math.min(...f.ranks.map((r) => r ?? Infinity));
  // ties: better single rank wins, then input order
  return [...fused.values()].sort((a, b) => b.score - a.score || bestRank(a) - bestRank(b));
}
