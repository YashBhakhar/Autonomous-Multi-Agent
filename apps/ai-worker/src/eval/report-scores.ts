import type { Report } from "@repo/shared-types";
import type { ReportCase } from "./report-cases.js";

// scores are 0..1, or null when they don't apply to the case; averages skip nulls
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

export function findingsOf(report: Report): { where: string; text: string; citations: number[] }[] {
  return (["keyFindings", "opportunities", "risks"] as const).flatMap((list) =>
    report[list].map((f, i) => ({ where: `${list}[${i}]`, text: f.text, citations: f.citations })),
  );
}

export function scoreCitations(report: Report): number {
  const findings = findingsOf(report);
  return findings.length > 0 && findings.every((f) => f.citations.length > 0) ? 1 : 0;
}

// models emit typography (a U+202F in "$100 billion" once scored as missing).
// NFKC fixes the spaces; dashes and quotes are folded by hand since NFKC keeps U+2010 and U+2019.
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

export function scoreCoverage(report: Report, mustMention: string[][]): number {
  if (mustMention.length === 0) return 1;
  const text = reportText(report);
  return mustMention.filter((group) => mentions(text, group)).length / mustMention.length;
}

export function missedTerms(report: Report, mustMention: string[][]): string[] {
  const text = reportText(report);
  return mustMention.filter((g) => !mentions(text, g)).map((g) => g.join("|"));
}

const mean = (values: Array<number | null>): number | null => {
  const present = values.filter((v): v is number => v !== null);
  return present.length ? present.reduce((a, b) => a + b, 0) / present.length : null;
};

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
  judged: JudgedClaim[] | null;
  // set when the judge failed; the case is re-judged on the next run
  judgeError?: string | null;
  missed: string[];
  // analyst + critic only, the researcher output is shared by every run
  tokens: { input: number; output: number };
  drafts: number;
  ms: number;
  traceId: string | null;
  jobId?: string;
}

export interface RunResult {
  runName: string;
  promptVersion: string;
  model: string;
  judgeModel: string;
  startedAt: string;
  updatedAt: string;
  cases: Record<string, CaseResult>;
}

// recompute deterministic scores with current code; only the judge verdicts (they cost tokens) are kept
export function rescoreRun(run: RunResult, cases: ReportCase[]): RunResult {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const rescored = Object.entries(run.cases).map(([id, result]) => {
    const testCase = byId.get(id);
    if (!testCase) return [id, result] as const; // case since removed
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
  delta: number | null;
}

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
