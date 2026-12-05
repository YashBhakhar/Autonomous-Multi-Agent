import { AGENT_STEPS } from "@repo/shared-types";
import type { Stats, StepStats } from "@repo/shared-types";
import { z } from "zod";

export const StatsQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(3650).optional(),
});
export type StatsQuery = z.infer<typeof StatsQuerySchema>;

export type Row = Record<string, unknown>;

export interface StatsRows {
  days: number | null;
  overview: Row;
  steps: Row[];
  usage: Row[];
  failures: Row[];
}

// pg returns bigint/numeric aggregates as strings, so everything goes through these
const num = (value: unknown): number => Number(value ?? 0);
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);
const iso = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(value as string | Date).toISOString();

// null means no data, not 0%
export const ratio = (part: number, whole: number): number | null =>
  whole > 0 ? part / whole : null;

// the worker writes errors as "<category>: <details>"; group by category only
export function failureReason(error: string | null | undefined): string {
  if (!error?.trim()) return "Unknown";
  const head = error
    .split(":")[0]!
    .replace(/\(.*?\)/g, "") // drops "(attempt 3/3)" etc.
    .replace(/\s+/g, " ")
    .trim();
  return head.length > 60 ? `${head.slice(0, 59)}…` : head || "Unknown";
}

export function groupFailures(rows: Row[], limit = 5): { reason: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const reason = failureReason(row.error as string | null);
    counts.set(reason, (counts.get(reason) ?? 0) + num(row.count));
  }
  const sorted = [...counts]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
  if (sorted.length <= limit) return sorted;
  const other = sorted.slice(limit - 1).reduce((sum, r) => sum + r.count, 0);
  return [...sorted.slice(0, limit - 1), { reason: "Other", count: other }];
}

function stepOrder(a: string, b: string): number {
  const rank = (s: string) => {
    const i = (AGENT_STEPS as readonly string[]).indexOf(s);
    return i === -1 ? AGENT_STEPS.length : i;
  };
  return rank(a) - rank(b) || a.localeCompare(b);
}

export function buildStats({ days, overview: o, steps, usage, failures }: StatsRows): Stats {
  const exactHits = num(o.exact_hits);
  const semanticHits = num(o.semantic_hits);
  const misses = num(o.misses);
  const prompt = num(o.prompt_tokens);
  const completion = num(o.completion_tokens);
  const saved = num(o.tokens_saved);
  const finishedRuns = num(o.finished_runs);
  const failed = num(o.failed);

  const tokensByStep = new Map(usage.map((u) => [String(u.step), num(u.tokens)]));
  const names = new Set([...steps.map((s) => String(s.step)), ...tokensByStep.keys()]);
  const byName = new Map(steps.map((s) => [String(s.step), s]));
  const stepStats: StepStats[] = [...names].sort(stepOrder).map((step) => {
    const s = byName.get(step) ?? {};
    return {
      step,
      passes: num(s.passes),
      avgMs: numOrNull(s.avg_ms),
      p50Ms: numOrNull(s.p50_ms),
      p95Ms: numOrNull(s.p95_ms),
      maxMs: numOrNull(s.max_ms),
      tokens: tokensByStep.get(step) ?? 0,
    };
  });

  return {
    days,
    generatedAt: iso(o.generated_at) ?? new Date().toISOString(),
    jobs: {
      total: num(o.total),
      completed: num(o.completed),
      failed,
      inProgress: num(o.in_progress),
      oldestInProgressAt: iso(o.oldest_in_progress_at),
    },
    cache: {
      exactHits,
      semanticHits,
      misses,
      bypassed: num(o.bypassed),
      skipped: num(o.skipped),
      untracked: num(o.untracked),
      hitRate: ratio(exactHits + semanticHits, exactHits + semanticHits + misses),
    },
    tokens: {
      prompt,
      completion,
      spent: prompt + completion,
      saved,
      savedShare: ratio(saved, prompt + completion + saved),
    },
    failures: {
      finishedRuns,
      failed,
      rate: ratio(failed, finishedRuns),
      reasons: groupFailures(failures),
    },
    latency: {
      queueP50Ms: numOrNull(o.queue_p50_ms),
      runAnswerP50Ms: numOrNull(o.run_answer_p50_ms),
      runAnswerP95Ms: numOrNull(o.run_answer_p95_ms),
      cacheAnswerP50Ms: numOrNull(o.cache_answer_p50_ms),
    },
    steps: stepStats,
  };
}
