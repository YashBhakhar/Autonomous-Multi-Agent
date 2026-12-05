import type { Report } from "@repo/shared-types";
import type { ReportCase } from "./report-cases.js";

/*
 * Phase 10.3: scoring one report against its case, and comparing two runs.
 * Pure functions (no LLM, no I/O), so they're unit-tested. Every score is in
 * 0..1, or null when it doesn't apply to the case (an out-of-scope case has
 * nothing to cover). Averages skip nulls.
 *
 *   citations   answerable: has findings, and every finding cites a chunk
 *   coverage    answerable: share of mustMention groups the report mentions
 *   grounded    any report with findings: share of claims the JUDGE found
 *               supported by the passages they cite (judge.ts)
 *   abstain     out-of-scope: 1 if the report has NO findings
 *   criticPass  1 if our own Critic passed it (the system's opinion of itself)
 *   quality     the case's mean of citations, coverage, grounded, abstain
 */

export const SCORE_NAMES = [
  "quality",
  "grounded",
  "coverage",
  "citations",
  "abstain",
  "criticPass",
] as const;
export type ScoreName = (typeof SCORE_NAMES)[number];
export type CaseScores = Record<ScoreName, number | null>;

/** Every claim-carrying item, with a stable label ("keyFindings[0]"...). */
export function findingsOf(report: Report): { where: string; text: string; citations: number[] }[] {
  return (["keyFindings", "opportunities", "risks"] as const).flatMap((list) =>
    report[list].map((f, i) => ({ where: `${list}[${i}]`, text: f.text, citations: f.citations })),
  );
}

export function scoreCitations(report: Report): number {
  const findings = findingsOf(report);
  return findings.length > 0 && findings.every((f) => f.citations.length > 0) ? 1 : 0;
}

/**
 * Text as the term matcher compares it. Models write typography: the first
 * live run's "$100 billion" had a NARROW NO-BREAK SPACE (U+202F) and was
 * scored as missing, with a non-breaking hyphen (U+2011) and a curly
 * apostrophe (U+2019) nearby. NFKC turns the odd spaces into plain ones;
 * dashes and quotes are folded by hand (NFKC keeps U+2010 and U+2019).
 */
export function normaliseForMatch(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‐-―−]/g, "-")
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”″]/g, '"')
    .replace(/\s+/g, " ");
}

function reportText(report: Report): string {
  return normaliseForMatch([report.summary, ...findingsOf(report).map((f) => f.text)].join("\n"));
}

const mentions = (text: string, group: string[]) =>
  group.some((alt) => text.includes(normaliseForMatch(alt)));

/** Share of groups with at least one alternative in the summary or a finding. */
export function scoreCoverage(report: Report, mustMention: string[][]): number {
  if (mustMention.length === 0) return 1;
  const text = reportText(report);
  return mustMention.filter((group) => mentions(text, group)).length / mustMention.length;
}

/** Which groups were missed: shown in the comparison, so a drop can be explained. */
export function missedTerms(report: Report, mustMention: string[][]): string[] {
  const text = reportText(report);
  return mustMention.filter((g) => !mentions(text, g)).map((g) => g.join("|"));
}

const mean = (values: Array<number | null>): number | null => {
  const present = values.filter((v): v is number => v !== null);
  return present.length ? present.reduce((a, b) => a + b, 0) / present.length : null;
};

/** `grounded`: the judge's share of supported claims, or null when there were no findings. */
export function scoreCase(
  testCase: ReportCase,
  report: Report,
  grounded: number | null,
): CaseScores {
  const answerable = testCase.kind === "answerable";
  const hasFindings = findingsOf(report).length > 0;
  const scores = {
    citations: answerable ? scoreCitations(report) : null,
    coverage: answerable ? scoreCoverage(report, testCase.mustMention) : null,
    grounded: hasFindings ? grounded : null,
    abstain: answerable ? null : hasFindings ? 0 : 1,
    criticPass: report.review?.verdict === "passed" ? 1 : 0,
  };
  return {
    ...scores,
    quality: mean([scores.citations, scores.coverage, scores.grounded, scores.abstain]),
  };
}

// --- Runs ------------------------------------------------------------------------------

export interface JudgedClaim {
  where: string;
  supported: boolean;
  reason: string;
}

export interface CaseResult {
  id: string;
  query: string;
  kind: ReportCase["kind"];
  report: Report;
  scores: CaseScores;
  /** The judge's verdict per claim (null: no findings, nothing to judge). */
  judged: JudgedClaim[] | null;
  /** Why the judge failed (the case is re-judged on the next run); null = judged or nothing to judge. */
  judgeError?: string | null;
  missed: string[];
  /** Analyst + Critic only (the Researcher's output is shared by every run). */
  tokens: { input: number; output: number };
  drafts: number;
  ms: number;
  /** Langfuse trace of this case's run, when tracing was on. */
  traceId: string | null;
  /** The id the case was traced under, so the judge joins the same trace. */
  jobId?: string;
}

/** One eval run: a prompt version on every case. Saved as JSON (eval-data/report/runs). */
export interface RunResult {
  runName: string;
  promptVersion: string;
  model: string;
  judgeModel: string;
  startedAt: string;
  updatedAt: string;
  cases: Record<string, CaseResult>;
}

/**
 * Recomputes every DETERMINISTIC score from the stored reports with the
 * CURRENT scorer code and cases; only the judge's verdict (it cost tokens)
 * is kept as stored. So a scorer fix applies to old runs for free, and two
 * runs being compared are always graded by the same rules.
 */
export function rescoreRun(run: RunResult, cases: ReportCase[]): RunResult {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const rescored = Object.entries(run.cases).map(([id, result]) => {
    const testCase = byId.get(id);
    if (!testCase) return [id, result] as const; // a case since removed: left as it was
    const grounded = result.judged
      ? result.judged.filter((j) => j.supported).length / result.judged.length
      : null;
    return [
      id,
      {
        ...result,
        scores: scoreCase(testCase, result.report, grounded),
        missed: missedTerms(result.report, testCase.mustMention),
      },
    ] as const;
  });
  return { ...run, cases: Object.fromEntries(rescored) };
}

export interface RunSummary {
  cases: number;
  scores: Record<ScoreName, number | null>;
  tokens: number;
  meanDrafts: number | null;
}

export function summariseRun(run: RunResult): RunSummary {
  const results = Object.values(run.cases);
  return {
    cases: results.length,
    scores: Object.fromEntries(
      SCORE_NAMES.map((name) => [name, mean(results.map((r) => r.scores[name]))]),
    ) as Record<ScoreName, number | null>,
    tokens: results.reduce((sum, r) => sum + r.tokens.input + r.tokens.output, 0),
    meanDrafts: mean(results.map((r) => r.drafts)),
  };
}

export interface CaseChange {
  id: string;
  before: number | null;
  after: number | null;
  /** after - before; null if either is missing. */
  delta: number | null;
}

/** Per-case quality, B vs A, biggest changes first: where to look in the reports. */
export function compareCases(a: RunResult, b: RunResult): CaseChange[] {
  const ids = [...new Set([...Object.keys(a.cases), ...Object.keys(b.cases)])];
  return ids
    .map((id) => {
      const before = a.cases[id]?.scores.quality ?? null;
      const after = b.cases[id]?.scores.quality ?? null;
      return {
        id,
        before,
        after,
        delta: before === null || after === null ? null : after - before,
      };
    })
    .sort((x, y) => Math.abs(y.delta ?? 0) - Math.abs(x.delta ?? 0) || x.id.localeCompare(y.id));
}
