/**
 * Phase 7.4 "Done when": a deliberately weak draft gets revised at least
 * once, and you can see it in Langfuse.
 *
 *   pnpm verify:critic <jobId>
 *
 * Submit the job with `[demo:weak-draft]` in the query: the Analyst's first
 * draft is then built weak on purpose (one claim no note supports, no risks).
 * The job id is REQUIRED (copy it from the job page URL).
 *
 * Checks, in Postgres (what the worker stored):
 *  - analyst and critic passes are numbered 1..n, n ≤ 3 (the cap held);
 *  - the loop revised: n ≥ 2, and critic #1 rejected draft 1 with feedback;
 *  - every critic pass after the first one reviewed a NEW draft;
 *  - the verdict matches the last critique, and jobs.result is the chosen draft.
 * And in Langfuse (what the trace shows):
 *  - one span per pass ("analyst #1", "critic #1", "analyst #2"...);
 *  - LLM calls (generations) nested under "analyst #2" and "critic #1".
 * Exits 1 if anything is wrong.
 */
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import { CritiqueSchema, ReportSchema } from "@repo/shared-types";
import type { Critique } from "@repo/shared-types";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { z } from "zod";
import { findJob, traceUrl, waitForObservations } from "./lib/langfuse.js";

const MAX_DRAFTS = 3; // = MAX_DRAFTS in apps/ai-worker/src/agents/critic.ts

const env = loadEnv(coreEnvSchema);
const job = await findJob(
  env.DATABASE_URL,
  process.argv.slice(2).find((a) => a !== "--"),
);
if (job.status !== "completed") {
  console.error(`❌ The job is ${job.status}: run this again when the page shows Completed.`);
  process.exit(1);
}

let failures = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${msg}`);
};

// --- Postgres -----------------------------------------------------------------
const client = new pg.Client({ connectionString: env.DATABASE_URL });
await client.connect();
const { rows: jobRows } = await client.query<{ query: string; result: unknown }>(
  `SELECT query, result FROM jobs WHERE id = $1`,
  [job.id],
);
const { rows: passes } = await client.query<{ step: string; iteration: number; output: unknown }>(
  `SELECT payload->>'step' AS step, coalesce((payload->>'iteration')::int, 1) AS iteration,
          payload->'output' AS output
   FROM job_events WHERE job_id = $1 AND type = 'step_completed' ORDER BY id`,
  [job.id],
);
const { rows: usage } = await client.query<{ step: string; iteration: number; tokens: string }>(
  `SELECT payload->>'step' AS step, coalesce((payload->>'iteration')::int, 1) AS iteration,
          sum((payload->>'inputTokens')::int + (payload->>'outputTokens')::int) AS tokens
   FROM job_events WHERE job_id = $1 AND type = 'llm_usage' GROUP BY 1, 2`,
  [job.id],
);
await client.end();

console.log(`  query: ${jobRows[0]?.query}`);
if (!jobRows[0]?.query.includes("[demo:weak-draft]")) {
  console.log("  NOTE no [demo:weak-draft] marker: draft 1 was a real draft, it may simply pass");
}

const CriticOutput = z.object({ critique: CritiqueSchema });
const AnalystOutput = z.object({ report: ReportSchema });
const analysts = passes.filter((p) => p.step === "analyst");
const critics = passes.filter((p) => p.step === "critic");
const critiques = critics.map((c) => CriticOutput.safeParse(c.output));
const tokensOf = (step: string, n: number) =>
  usage.find((u) => u.step === step && u.iteration === n)?.tokens ?? "0";

console.log("\nThe loop:");
analysts.forEach((a, i) => {
  const c = critiques[i];
  const critique: Critique | undefined = c?.success ? c.data.critique : undefined;
  const checks = critique
    ? Object.entries(critique.checks)
        .map(([k, v]) => `${k} ${v ? "✓" : "✗"}`)
        .join("  ")
    : "(no review)";
  console.log(
    `  draft ${a.iteration} (analyst ${tokensOf("analyst", a.iteration)} tokens) → ` +
      `critic #${a.iteration} (${tokensOf("critic", a.iteration)} tokens): ` +
      `${critique?.pass ? "PASS" : "FAIL"}  ${checks}`,
  );
  critique?.feedback.forEach((f) =>
    console.log(`      - [${f.criterion}] ${f.where}: ${f.problem}`),
  );
});
console.log();

const n = analysts.length;
const numbered = (list: typeof passes) => list.every((p, i) => p.iteration === i + 1);
check(
  n >= 1 && n <= MAX_DRAFTS && critics.length === n && numbered(analysts) && numbered(critics),
  `analyst and critic passes are numbered 1..${n}, at most ${MAX_DRAFTS} (the cap held)`,
);
check(
  critiques.every((c) => c.success),
  "every critic checkpoint matches CritiqueSchema",
);
const first = critiques[0]?.success ? critiques[0].data.critique : undefined;
check(
  n >= 2 && first?.pass === false && first.feedback.length > 0,
  "draft 1 was rejected with feedback, and the Analyst revised it",
);
const drafts = analysts.map((a) => AnalystOutput.safeParse(a.output));
check(
  drafts.every(
    (d, i) =>
      i === 0 ||
      (d.success &&
        drafts[i - 1]?.success &&
        !isDeepStrictEqual(d.data.report, drafts[i - 1]!.data!.report)),
  ),
  "every revision is a different draft from the one before",
);

const result = ReportSchema.safeParse(jobRows[0]?.result);
const review = result.success ? result.data.review : undefined;
const last = critiques.at(-1);
const lastPassed = last?.success ? last.data.critique.pass : undefined;
check(
  review !== undefined &&
    review.drafts === n &&
    (review.verdict === "passed") === (lastPassed === true),
  `the stored verdict "${review?.verdict}" matches the last critique (${lastPassed ? "pass" : "fail"}), ${n} draft(s)`,
);
const chosen = drafts[(review?.chosenDraft ?? 0) - 1];
const { review: _review, ...stored } = result.success ? result.data : { review: undefined };
check(
  chosen?.success === true && isDeepStrictEqual(chosen.data.report, stored),
  `jobs.result is draft ${review?.chosenDraft} (plus the review)`,
);

// --- Langfuse -------------------------------------------------------------------
const expected = analysts.flatMap((a) => [`analyst #${a.iteration}`, `critic #${a.iteration}`]);
const obs = await waitForObservations(job, (o) =>
  expected.every((name) => o.some((x) => x.name === name)),
);
const byId = new Map(obs.map((o) => [o.id, o]));
const missing = expected.filter((name) => !obs.some((o) => o.name === name && o.type === "SPAN"));
check(
  obs.length > 0 && missing.length === 0,
  `Langfuse has a span per pass: ${expected.join(", ")}` +
    (missing.length ? ` (missing: ${missing.join(", ")})` : ""),
);
const callsUnder = (span: string) =>
  obs.filter((o) => o.type === "GENERATION" && byId.get(o.parentObservationId ?? "")?.name === span)
    .length;
check(
  callsUnder("critic #1") > 0 && (n < 2 || callsUnder("analyst #2") > 0),
  `LLM calls nested under "critic #1" (${callsUnder("critic #1")}) and "analyst #2" (${callsUnder("analyst #2")})`,
);
console.log(`\nOpen in Langfuse: ${traceUrl(obs, job.id)}`);

console.log(failures === 0 ? "\nOK" : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
