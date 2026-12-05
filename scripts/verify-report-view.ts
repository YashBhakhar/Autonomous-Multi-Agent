/**
 * Phase 9.3: the report view shows the stored report, and every citation
 * opens the exact passage it came from.
 *
 *   pnpm verify:report-view <jobId>
 *
 * Read-only: it creates no jobs and calls no LLM. Needs the gateway
 * (API_URL, default http://localhost:4000) and the web app (WEB_URL, default
 * http://localhost:3000) running. Exits 1 if anything is wrong.
 *
 * Checks, for a completed job with a report:
 *  - `GET /jobs/:id/sources` returns one passage per cited chunk, in citation
 *    order, with the SAME text as the `chunks` table;
 *  - it returns nothing the report doesn't cite (scoping), [] for a job
 *    without a report, 404 for an unknown job and 400 for a malformed id;
 *  - the page shows the summary and every point, one [n] marker per citation
 *    numbered by first use, one expandable source per citation, and each
 *    passage's text.
 */
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import { JobSourcesResponseSchema, ReportSchema } from "@repo/shared-types";
import pg from "pg";

const API = process.env.API_URL ?? "http://localhost:4000";
const WEB = process.env.WEB_URL ?? "http://localhost:3000";
const jobId = process.argv[2];
if (!jobId) {
  console.error(
    "Usage: pnpm verify:report-view <jobId>   (a completed job, from the URL of its page)",
  );
  process.exit(2);
}

const env = loadEnv(coreEnvSchema);
const client = new pg.Client({ connectionString: env.DATABASE_URL });
await client.connect();

let failures = 0;
const check = (ok: boolean, label: string, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
};

/** How React writes text into HTML. */
const escapeHtml = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");

try {
  // --- The job and its report ---------------------------------------------
  const jobRes = await fetch(`${API}/jobs/${jobId}`);
  if (!jobRes.ok) throw new Error(`GET /jobs/${jobId} → ${jobRes.status}`);
  const job = (await jobRes.json()) as { status: string; result: unknown };
  const parsed = ReportSchema.safeParse(job.result);
  if (!parsed.success) {
    throw new Error(`job ${jobId} is ${job.status} and has no report in the 7.3+ format`);
  }
  const report = parsed.data;
  const citedIds = report.citations.map((c) => c.chunkId);
  console.log(
    `Job ${jobId}: ${report.keyFindings.length} key findings, ${citedIds.length} sources\n`,
  );

  // --- GET /jobs/:id/sources vs the chunks table ----------------------------
  const sourcesRes = await fetch(`${API}/jobs/${jobId}/sources`);
  const { passages } = JobSourcesResponseSchema.parse(await sourcesRes.json());
  const { rows } = await client.query<{ id: string; content: string }>(
    "select id, content from chunks where id = any($1::bigint[])",
    [citedIds],
  );
  const stored = new Map(rows.map((r) => [Number(r.id), r.content]));
  const expectedIds = citedIds.filter((id) => stored.has(id));
  check(
    JSON.stringify(passages.map((p) => p.chunkId)) === JSON.stringify(expectedIds),
    "one passage per cited chunk that still exists, in citation order",
    `${passages.length}/${citedIds.length}`,
  );
  check(
    passages.every((p) => stored.get(p.chunkId) === p.content),
    "each passage's text is exactly the chunk in Postgres",
  );
  check(
    passages.every((p) => citedIds.includes(p.chunkId)),
    "no passage the report doesn't cite",
  );

  // Other cases of the endpoint.
  const unknown = await fetch(`${API}/jobs/00000000-0000-4000-8000-00000000ffff/sources`);
  check(unknown.status === 404, "unknown job → 404", String(unknown.status));
  const malformed = await fetch(`${API}/jobs/not-a-uuid/sources`);
  check(malformed.status === 400, "malformed id → 400", String(malformed.status));
  const { rows: noReport } = await client.query<{ id: string }>(
    "select id from jobs where result is null limit 1",
  );
  if (noReport[0]) {
    const res = await fetch(`${API}/jobs/${noReport[0].id}/sources`);
    const body = JobSourcesResponseSchema.parse(await res.json());
    check(body.passages.length === 0, "a job without a report → no passages");
  }

  // --- The page --------------------------------------------------------------
  const pageRes = await fetch(`${WEB}/jobs/${jobId}`);
  const html = await pageRes.text();
  check(pageRes.ok, `GET ${WEB}/jobs/${jobId}`, String(pageRes.status));
  check(html.includes(escapeHtml(report.summary)), "the summary is on the page");
  const points = [...report.keyFindings, ...report.opportunities, ...report.risks];
  const missing = points.filter((p) => !html.includes(escapeHtml(p.text)));
  check(
    missing.length === 0,
    "every point is on the page",
    `${points.length - missing.length}/${points.length}`,
  );

  const markers = [...html.matchAll(/<a href="#source-(\d+)"/g)].map((m) => Number(m[1]));
  const citationCount = points.reduce((sum, p) => sum + p.citations.length, 0);
  check(
    markers.length === citationCount,
    "one [n] marker per citation",
    `${markers.length}/${citationCount}`,
  );
  // Numbered by first use: each NEW number is the next one (1, 2, 1, 3…).
  let highest = 0;
  const byFirstUse = markers.every((n) => (n <= highest ? true : n === ++highest));
  check(byFirstUse, "markers are numbered by first use", markers.join(" "));

  const sourceBlocks = [...html.matchAll(/<details id="source-(\d+)"/g)].length;
  check(
    sourceBlocks === citedIds.length,
    "one expandable source per citation",
    `${sourceBlocks}/${citedIds.length}`,
  );
  const shown = passages.filter((p) => html.includes(escapeHtml(p.content)));
  check(
    shown.length === passages.length,
    "each passage's text is on the page",
    `${shown.length}/${passages.length}`,
  );
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
  failures++;
} finally {
  await client.end();
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
