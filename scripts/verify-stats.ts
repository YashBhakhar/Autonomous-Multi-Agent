/**
 * Phase 9.4: `GET /stats` computes the right numbers.
 *
 *   pnpm verify:stats
 *
 * Read-only: no jobs, no LLM. Needs the gateway (API_URL, default
 * http://localhost:4000) and, for the page check, the web app (WEB_URL,
 * default http://localhost:3000). Exits 1 if anything is wrong. Run it while
 * no job is running: a job that changes between the API call and the check
 * (correctly) makes them disagree.
 *
 * The gateway aggregates IN SQL (FILTER, percentile_cont). This script loads
 * the raw rows and recomputes every number IN JAVASCRIPT, a second,
 * independent implementation, for each window the page offers (24 h, 7 d,
 * 30 d, all). Then: bad `days` values are 400s, and /stats renders.
 */
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import { StatsSchema } from "@repo/shared-types";
import type { Stats } from "@repo/shared-types";
import pg from "pg";

const API = process.env.API_URL ?? "http://localhost:4000";
const WEB = process.env.WEB_URL ?? "http://localhost:3000";
const env = loadEnv(coreEnvSchema);
const client = new pg.Client({ connectionString: env.DATABASE_URL });
await client.connect();

let failures = 0;
const check = (ok: boolean, label: string, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
};

/** Postgres's percentile_cont: linear interpolation between the closest ranks. */
function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = p * (sorted.length - 1);
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (position - low);
}
const ratio = (part: number, whole: number) => (whole > 0 ? part / whole : null);
/** Timestamps reach JS as milliseconds (Postgres keeps µs): allow 2 ms. */
const close = (a: number | null, b: number | null, tolerance = 2) =>
  a === null || b === null ? a === b : Math.abs(a - b) <= tolerance;
const show = (n: number | null) => (n === null ? "null" : String(Math.round(n * 1000) / 1000));

interface JobRow {
  status: string;
  cache_status: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  tokens_saved: number;
  cache_lookup_ms: number | null;
  error: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

async function expected(days: number | null) {
  // The window, measured on the database's clock like the gateway's.
  const since =
    days === null ? "true" : `j.created_at >= now() - make_interval(days => ${Number(days)})`;
  const { rows: jobs } = await client.query<JobRow>(`select * from jobs j where ${since}`);
  const { rows: events } = await client.query<{ type: string; payload: Record<string, unknown> }>(
    `select e.type, e.payload from job_events e join jobs j on j.id = e.job_id
     where e.type in ('step_completed', 'llm_usage') and ${since}`,
  );

  const hit = (j: JobRow) => j.cache_status === "exact_hit" || j.cache_status === "semantic_hit";
  const count = (pred: (j: JobRow) => boolean) => jobs.filter(pred).length;
  const answerMs = (j: JobRow) =>
    j.finished_at!.getTime() - j.created_at.getTime() + (j.cache_lookup_ms ?? 0);

  const hits = count(hit);
  const misses = count((j) => j.cache_status === "miss");
  const spent = jobs.reduce((s, j) => s + j.prompt_tokens + j.completion_tokens, 0);
  const saved = jobs.reduce((s, j) => s + j.tokens_saved, 0);
  const finishedRuns = count((j) => ["completed", "failed"].includes(j.status) && !hit(j));
  const failed = count((j) => j.status === "failed");
  const ranAndCompleted = jobs.filter((j) => j.status === "completed" && !hit(j));

  const durations = new Map<string, number[]>();
  const tokens = new Map<string, number>();
  for (const e of events) {
    const step = String(e.payload.step);
    if (e.type === "step_completed") {
      durations.set(step, [...(durations.get(step) ?? []), Number(e.payload.durationMs)]);
    } else {
      const used = Number(e.payload.inputTokens) + Number(e.payload.outputTokens);
      tokens.set(step, (tokens.get(step) ?? 0) + used);
    }
  }

  return {
    total: jobs.length,
    inProgress: count((j) => j.status === "queued" || j.status === "running"),
    hitRate: ratio(hits, hits + misses),
    spent,
    saved,
    savedShare: ratio(saved, spent + saved),
    failureRate: ratio(failed, finishedRuns),
    failed,
    queueP50: percentile(
      jobs
        .filter((j) => j.started_at && !hit(j))
        .map((j) => j.started_at!.getTime() - j.created_at.getTime()),
      0.5,
    ),
    runP50: percentile(ranAndCompleted.map(answerMs), 0.5),
    runP95: percentile(ranAndCompleted.map(answerMs), 0.95),
    cacheP50: percentile(jobs.filter((j) => j.status === "completed" && hit(j)).map(answerMs), 0.5),
    durations,
    tokens,
  };
}

function compare(label: string, api: Stats, want: Awaited<ReturnType<typeof expected>>) {
  const problems: string[] = [];
  const eq = (name: string, got: number | null, exp: number | null, tolerance = 1e-9) => {
    if (!close(got, exp, tolerance)) problems.push(`${name}: API ${show(got)} vs ${show(exp)}`);
  };
  eq("jobs", api.jobs.total, want.total);
  eq("in progress", api.jobs.inProgress, want.inProgress);
  eq("hit rate", api.cache.hitRate, want.hitRate);
  eq("tokens spent", api.tokens.spent, want.spent);
  eq("tokens saved", api.tokens.saved, want.saved);
  eq("saved share", api.tokens.savedShare, want.savedShare);
  eq("failure rate", api.failures.rate, want.failureRate);
  eq(
    "failures by cause (sum)",
    api.failures.reasons.reduce((s, r) => s + r.count, 0),
    want.failed,
  );
  eq("queue p50", api.latency.queueP50Ms, want.queueP50, 2);
  eq("run p50", api.latency.runAnswerP50Ms, want.runP50, 2);
  eq("run p95", api.latency.runAnswerP95Ms, want.runP95, 2);
  eq("cache p50", api.latency.cacheAnswerP50Ms, want.cacheP50, 2);
  const names = new Set([...want.durations.keys(), ...want.tokens.keys()]);
  eq("step rows", api.steps.length, names.size);
  for (const step of api.steps) {
    const d = want.durations.get(step.step) ?? [];
    eq(`${step.step} passes`, step.passes, d.length);
    eq(`${step.step} p50`, step.p50Ms, percentile(d, 0.5), 1e-6);
    eq(`${step.step} p95`, step.p95Ms, percentile(d, 0.95), 1e-6);
    eq(`${step.step} max`, step.maxMs, d.length ? Math.max(...d) : null);
    eq(`${step.step} tokens`, step.tokens, want.tokens.get(step.step) ?? 0);
  }
  check(
    problems.length === 0,
    `${label}: ${api.jobs.total} jobs, every number matches`,
    problems.join("; "),
  );
}

try {
  for (const days of [1, 7, 30, null]) {
    const res = await fetch(`${API}/stats${days === null ? "" : `?days=${days}`}`);
    if (!res.ok) throw new Error(`GET /stats?days=${days} → ${res.status}`);
    const api = StatsSchema.parse(await res.json());
    compare(days === null ? "all time" : `last ${days} day(s)`, api, await expected(days));
  }

  for (const bad of ["0", "-3", "1.5", "abc"]) {
    const res = await fetch(`${API}/stats?days=${bad}`);
    check(res.status === 400, `days=${bad} → 400`, String(res.status));
  }

  const page = await fetch(`${WEB}/stats?range=all`);
  const html = await page.text();
  check(
    page.ok && html.includes("Cache hit rate") && html.includes("Time per step"),
    `GET ${WEB}/stats renders`,
    String(page.status),
  );
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
  failures++;
} finally {
  await client.end();
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
