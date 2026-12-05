/**
 * Phase 10.3: compares two report-eval runs (no LLM calls).
 *
 *   pnpm eval:compare analyst-v1 analyst-v2
 *   pnpm eval:compare analyst-v1               → one run's summary
 *
 * Prints the mean of every score for A and B with the difference, the cost
 * (tokens, drafts), and the cases that changed most, with what the judge
 * rejected and which expected terms were missed, so a number can be traced
 * back to the reports that produced it.
 */
import { existsSync, readFileSync } from "node:fs";
import { REPORT_CASES } from "./report-cases.js";
import { SCORE_NAMES, compareCases, rescoreRun, summariseRun } from "./report-scores.js";
import type { RunResult } from "./report-scores.js";

const RUNS_DIR = new URL("../../eval-data/report/runs/", import.meta.url);
const names = process.argv.slice(2).filter((a) => a !== "--");
if (names.length < 1 || names.length > 2) {
  console.error("Usage: pnpm eval:compare <runA> [runB]");
  process.exit(1);
}

function load(name: string): RunResult {
  const file = new URL(`${name}.json`, RUNS_DIR);
  if (!existsSync(file)) throw new Error(`no run "${name}" in ${RUNS_DIR.pathname}`);
  // Graded with the CURRENT scorers (the judge verdicts are reused as stored).
  return rescoreRun(JSON.parse(readFileSync(file, "utf8")) as RunResult, REPORT_CASES);
}

const runs = names.map(load);
const summaries = runs.map(summariseRun);
const f = (v: number | null | undefined, digits = 3) =>
  v === null || v === undefined ? "-" : v.toFixed(digits);
const signed = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(3)}`;

for (const [i, run] of runs.entries()) {
  const missing = REPORT_CASES.length - summaries[i]!.cases;
  console.log(
    `${"AB"[i]} = ${run.runName}: prompt ${run.promptVersion}, ${run.model}, judge ${run.judgeModel}, ` +
      `${summaries[i]!.cases} cases${missing ? ` (⚠️  ${missing} missing: not comparable yet)` : ""}`,
  );
}

const rows: Record<string, Record<string, string>> = {};
for (const name of SCORE_NAMES) {
  const [a, b] = summaries.map((s) => s.scores[name]);
  rows[name] = {
    A: f(a),
    ...(runs.length === 2
      ? { B: f(b), "B - A": a != null && b != null ? signed(b - a) : "-" }
      : {}),
  };
}
rows["tokens (analyst+critic)"] = {
  A: String(summaries[0]!.tokens),
  ...(runs.length === 2
    ? {
        B: String(summaries[1]!.tokens),
        "B - A": `${summaries[1]!.tokens - summaries[0]!.tokens > 0 ? "+" : ""}${summaries[1]!.tokens - summaries[0]!.tokens}`,
      }
    : {}),
};
rows["mean drafts"] = {
  A: f(summaries[0]!.meanDrafts, 2),
  ...(runs.length === 2 ? { B: f(summaries[1]!.meanDrafts, 2), "B - A": "" } : {}),
};
console.table(rows);

if (runs.length === 2) {
  const [a, b] = runs as [RunResult, RunResult];
  const changed = compareCases(a, b).filter((c) => c.delta !== null && Math.abs(c.delta) >= 0.01);
  console.log(
    changed.length
      ? "\nCases whose quality changed (biggest first):"
      : "\nNo case changed quality.",
  );
  for (const c of changed) {
    console.log(`  ${c.id.padEnd(20)} ${f(c.before, 2)} → ${f(c.after, 2)}  (${signed(c.delta!)})`);
    for (const [label, run] of [
      ["A", a],
      ["B", b],
    ] as const) {
      const r = run.cases[c.id]!;
      const rejected = (r.judged ?? [])
        .filter((j) => !j.supported)
        .map((j) => `${j.where}: ${j.reason}`);
      if (r.missed.length) console.log(`      ${label} missed: ${r.missed.join(", ")}`);
      for (const why of rejected) console.log(`      ${label} unsupported ${why}`);
      if (r.kind === "out-of-scope" && r.scores.abstain === 0)
        console.log(`      ${label} answered an out-of-scope request`);
    }
  }
  console.log(
    "\nNote: 15 cases at temperature 0.2. A difference under ~0.05 can be run-to-run noise;" +
      " re-run the closer version before deciding on a small gap.",
  );
}
