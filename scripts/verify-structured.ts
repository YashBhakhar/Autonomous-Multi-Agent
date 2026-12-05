/**
 * Phase 5.2 "Done when": every structured LLM result in Postgres matches its
 * Zod schema. Reads the database directly (not through the worker), so it
 * checks what was actually STORED.
 *
 *   pnpm verify:structured            → check all jobs
 *   pnpm verify:structured <jobId>    → also print that job's summary + result
 *
 * Checks (each shape is accepted as of the phase that introduced it):
 *  - every `researcher` step_completed output → ResearcherOutputSchema (7.3+),
 *    or SummarySchema (written by 5.2–7.2)
 *  - every `analyst` step_completed output    → { report: ReportSchema } (7.3+)
 *  - every `critic` step_completed output     → { critique: CritiqueSchema, reviews } (7.4+)
 *  - every completed job's `jobs.result`      → ReportSchema (7.3+), or the
 *    { summary } placeholder (5.2–7.2). Before 5.2: null, counted, not failed.
 * Exits with code 1 if anything is invalid.
 */
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import {
  CritiqueSchema,
  ReportSchema,
  ResearcherOutputSchema,
  SummarySchema,
} from "@repo/shared-types";
import pg from "pg";
import { z } from "zod";

/** jobs.result and the researcher output as stored between Phase 5.2 and 7.2. */
const LegacyResultSchema = z.object({ summary: z.string().min(1) }).strict();
const ResearcherAnyVersion = z.union([ResearcherOutputSchema, SummarySchema]);
const ResultAnyVersion = z.union([ReportSchema, LegacyResultSchema]);
const AnalystOutputSchema = z.object({
  report: ReportSchema,
  iteration: z.number().int().positive().optional(), // 7.4+
});
/** 7.4+. The 7.3 fake critic stored no output, so it never shows up here. */
const CriticOutputSchema = z.object({
  critique: CritiqueSchema,
  reviews: z
    .array(
      z.object({
        iteration: z.number().int().positive(),
        report: ReportSchema,
        critique: CritiqueSchema,
      }),
    )
    .length(1),
});

const env = loadEnv(coreEnvSchema);
const jobId = process.argv[2];
const client = new pg.Client({ connectionString: env.DATABASE_URL });
await client.connect();

let invalid = 0;
function check(label: string, schema: z.ZodType, value: unknown): void {
  const result = schema.safeParse(value);
  if (result.success) return;
  invalid++;
  const problems = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
  console.log(`❌ ${label}\n   ${problems.join("\n   ")}`);
}

try {
  const summaries = await client.query<{ job_id: string; output: unknown }>(
    `SELECT job_id, payload->'output' AS output FROM job_events
     WHERE type = 'step_completed' AND payload->>'step' = 'researcher'
       AND payload ? 'output'`,
  );
  for (const row of summaries.rows)
    check(`researcher output of job ${row.job_id}`, ResearcherAnyVersion, row.output);
  const researcherNew = summaries.rows.filter(
    (r) => ResearcherOutputSchema.safeParse(r.output).success,
  ).length;

  const analysts = await client.query<{ job_id: string; output: unknown }>(
    `SELECT job_id, payload->'output' AS output FROM job_events
     WHERE type = 'step_completed' AND payload->>'step' = 'analyst'
       AND payload ? 'output'`,
  );
  for (const row of analysts.rows)
    check(`analyst output of job ${row.job_id}`, AnalystOutputSchema, row.output);

  const critics = await client.query<{ job_id: string; output: unknown }>(
    `SELECT job_id, payload->'output' AS output FROM job_events
     WHERE type = 'step_completed' AND payload->>'step' = 'critic'
       AND payload ? 'output'`,
  );
  for (const row of critics.rows)
    check(`critic output of job ${row.job_id}`, CriticOutputSchema, row.output);

  const completed = await client.query<{ id: string; result: unknown }>(
    `SELECT id, result FROM jobs WHERE status = 'completed'`,
  );
  const withResult = completed.rows.filter((r) => r.result !== null);
  for (const row of withResult) check(`result of job ${row.id}`, ResultAnyVersion, row.result);
  const reports = withResult.filter((r) => ReportSchema.safeParse(r.result).success).length;

  console.log(
    `Researcher outputs: ${summaries.rowCount} (${researcherNew} from 7.3+)  |  ` +
      `analyst outputs: ${analysts.rowCount}  |  critic outputs: ${critics.rowCount}
` +
      `Completed jobs: ${completed.rowCount} (${reports} with a 7.3 Report, ` +
      `${withResult.length - reports} with the 5.2 placeholder, ` +
      `${completed.rowCount! - withResult.length} from before 5.2)`,
  );

  if (jobId) {
    const one = await client.query(
      `SELECT j.status, j.result, e.payload->'output' AS summary
       FROM jobs j LEFT JOIN job_events e
         ON e.job_id = j.id AND e.type = 'step_completed' AND e.payload->>'step' = 'researcher'
       WHERE j.id = $1`,
      [jobId],
    );
    console.log(`\nJob ${jobId}:`, JSON.stringify(one.rows[0] ?? "not found", null, 2));
  }

  console.log(
    invalid === 0 ? "\n✅ Everything stored matches its schema" : `\n❌ ${invalid} invalid`,
  );
  process.exitCode = invalid === 0 ? 0 : 1;
} finally {
  await client.end();
}
