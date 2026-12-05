/*
 * Retrieval metrics (Phase 6.6).
 *
 * hit@k  share of questions whose answer is in the top k results. "Did the
 *        LLM get to see the answer at all?" The number that matters most
 *        for RAG: a missed chunk can't be fixed by a better prompt.
 * MRR@k  Mean Reciprocal Rank: average of 1/rank (rank 1 → 1, rank 2 → 0.5,
 *        rank 5 → 0.2, not in the top k → 0). Rewards putting it FIRST.
 * context tokens  how much text the top k sends to the LLM. Bigger chunks
 *        make hit@k easier and cost more: always read the two together.
 */

/** Lower-case, whitespace collapsed: "Retro++\n includes" ≈ "retro++ includes". */
export function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** 1-based rank of the first result containing the answer phrase, or null. */
export function answerRank(contents: string[], answer: string): number | null {
  const needle = normalise(answer);
  const i = contents.findIndex((c) => normalise(c).includes(needle));
  return i === -1 ? null : i + 1;
}

export interface Scores {
  hitAtK: number;
  mrr: number;
}

/** hit@k and MRR@k over per-question ranks (null = not found). */
export function score(ranks: Array<number | null>, k: number): Scores {
  if (ranks.length === 0) return { hitAtK: 0, mrr: 0 };
  const within = ranks.map((r) => (r !== null && r <= k ? r : null));
  return {
    hitAtK: within.filter((r) => r !== null).length / ranks.length,
    mrr: within.reduce<number>((sum, r) => sum + (r ? 1 / r : 0), 0) / ranks.length,
  };
}
