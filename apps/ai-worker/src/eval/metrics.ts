export function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

export function answerRank(contents: string[], answer: string): number | null {
  const needle = normalise(answer);
  const i = contents.findIndex((c) => normalise(c).includes(needle));
  return i === -1 ? null : i + 1;
}

export interface Scores {
  hitAtK: number;
  mrr: number;
}

export function score(ranks: Array<number | null>, k: number): Scores {
  if (ranks.length === 0) return { hitAtK: 0, mrr: 0 };
  const within = ranks.map((r) => (r !== null && r <= k ? r : null));
  return {
    hitAtK: within.filter((r) => r !== null).length / ranks.length,
    mrr: within.reduce<number>((sum, r) => sum + (r ? 1 / r : 0), 0) / ranks.length,
  };
}
