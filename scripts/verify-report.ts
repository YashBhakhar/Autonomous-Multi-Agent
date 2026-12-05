/**
 * Phase 7.3 "Done when": a job's report is a valid Report, and every citation
 * leads back to the Researcher's notes and to a real chunk.
 *
 *   pnpm verify:report <jobId>
 *
 * The job id is REQUIRED (copy it from the job page URL): a "latest job"
 * fallback would silently check an old job when a submit failed.
 * Reads Postgres only. Exits 1 if anything is wrong.
 *
 * Checks:
 *  - the job is completed and jobs.result matches ReportSchema;
 *  - the researcher checkpoint matches ResearcherOutputSchema;
 *  - jobs.result is exactly the chosen analyst draft's report (7.4: plus
 *    the review; with the Critic loop there can be up to 3 drafts);
 *  - every citation is a chunk the notes cite (the Analyst saw only the notes);
 *  - every citation's chunk exists in `chunks` now, with the same URL.
 */
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import { ReportSchema, ResearcherOutputSchema } from "@repo/shared-types";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";

const jobId = process.argv.slice(2).find((a) => a !== "--");
if (!jobId || !/^[0-9a-f-]{36}$/i.test(jobId)) {
  console.error("Usage: pnpm verify:report <jobId>   (copy the id from the job page URL)");
  process.exit(2);
}

const env = loadEnv(coreEnvSchema);
const client = new pg.Client({ connectionString: env.DATABASE_URL });
await client.connect();

let failures = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${msg}`);
};

try {
  const job = await client.query<{
    status: string;
    query: string;
    url: string | null;
    result: unknown;
  }>(`SELECT status, query, url, result FROM jobs WHERE id = $1`, [jobId]);
  const row = job.rows[0];
  if (!row) {
    console.error(`Job ${jobId} not found`);
    process.exit(1);
  }
  console.log(`Job ${jobId}\n  query: ${row.query}${row.url ? `\n  url:   ${row.url}` : ""}`);
  console.log(`  status: ${row.status}\n`);
  if (row.status !== "completed") {
    console.error(
      row.status === "failed"
        ? "The job failed: no report to check (see the error on the job page)."
        : "The job hasn't finished yet: run this again when the page shows Completed.",
    );
    process.exit(1);
  }

  const outputs = await client.query<{ step: string; iteration: number; output: unknown }>(
    `SELECT payload->>'step' AS step, coalesce((payload->>'iteration')::int, 1) AS iteration,
            payload->'output' AS output FROM job_events
     WHERE job_id = $1 AND type = 'step_completed'`,
    [jobId],
  );
  const outputOf = (step: string, iteration = 1) =>
    outputs.rows.find((r) => r.step === step && r.iteration === iteration)?.output;
  const usage = await client.query<{ step: string; calls: string; tokens: string }>(
    `SELECT payload->>'step' AS step, count(*) AS calls,
            sum((payload->>'inputTokens')::int + (payload->>'outputTokens')::int) AS tokens
     FROM job_events WHERE job_id = $1 AND type = 'llm_usage' GROUP BY 1 ORDER BY 1`,
    [jobId],
  );

  const report = ReportSchema.safeParse(row.result);
  const research = ResearcherOutputSchema.safeParse(outputOf("researcher"));

  if (report.success) {
    const r = report.data;
    console.log(`Summary: ${r.summary}\n`);
    console.log(
      `${r.keyFindings.length} key findings, ${r.opportunities.length} opportunities, ` +
        `${r.risks.length} risks, ${r.citations.length} citations:`,
    );
    r.citations.forEach((c) => console.log(`  [${c.chunkId}] ${c.title ?? c.url} > ${c.section}`));
    if (r.review) {
      console.log(
        `
Review: ${r.review.verdict}, draft ${r.review.chosenDraft} of ${r.review.drafts}` +
          (r.review.openIssues.length ? `, ${r.review.openIssues.length} open issue(s)` : ""),
      );
    }
  }
  console.log(
    `\nLLM usage: ${usage.rows.map((u) => `${u.step} ${u.calls} call(s) ${u.tokens} tokens`).join(", ") || "none"}\n`,
  );

  check(
    report.success,
    "jobs.result matches ReportSchema (every finding's ids resolve to a citation)",
  );
  if (!report.success) console.log(report.error.issues.slice(0, 5));
  check(research.success, "the researcher checkpoint matches ResearcherOutputSchema");
  if (!research.success) console.log(research.error.issues.slice(0, 5));

  // 7.4: the stored report is the CHOSEN draft plus its review (7.3: draft 1, no review).
  const chosenDraft = report.success ? (report.data.review?.chosenDraft ?? 1) : 1;
  const analyst = outputOf("analyst", chosenDraft) as { report?: unknown } | undefined;
  const { review: _review, ...withoutReview } = (row.result ?? {}) as Record<string, unknown>;
  check(
    isDeepStrictEqual(analyst?.report, withoutReview),
    `jobs.result is the report of analyst draft ${chosenDraft}`,
  );

  if (report.success && research.success) {
    const citations = report.data.citations;
    const noted = new Set(research.data.notes.facts.map((f) => f.chunkId));
    const notInNotes = citations.filter((c) => !noted.has(c.chunkId)).map((c) => c.chunkId);
    check(
      notInNotes.length === 0,
      `every citation is a chunk the notes cite` +
        (notInNotes.length ? ` (not in notes: ${notInNotes.join(", ")})` : ""),
    );

    const ids = citations.map((c) => c.chunkId);
    const found = await client.query<{ id: number; url: string }>(
      `SELECT c.id, s.url FROM chunks c JOIN sources s ON s.id = c.source_id WHERE c.id = ANY($1)`,
      [ids],
    );
    const urlOf = new Map(found.rows.map((f) => [Number(f.id), f.url]));
    const bad = citations.filter((c) => urlOf.get(c.chunkId) !== c.url).map((c) => c.chunkId);
    check(
      bad.length === 0,
      `every citation's chunk exists in chunks, with the same URL (${ids.length} checked` +
        (bad.length ? `, wrong or missing: ${bad.join(", ")})` : ")"),
    );
    if (report.data.keyFindings.length === 0) {
      console.log("  NOTE the sources had nothing on this query: a 'nothing found' report");
    }
  }
} finally {
  await client.end();
}

console.log(failures === 0 ? "\nOK" : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
