/**
 * Phase 10.4: LOAD TEST. Sends 100 jobs at the real gateway with autocannon,
 * and watches queue depth, the rate limits and worker throughput.
 *
 *   pnpm load:test                       (defaults below)
 *   pnpm load:test --rate-max 1000       (lift the limiter: concurrency binds)
 *   pnpm load:test --provider-429 3      (3 jobs get a 429 from the "LLM")
 *
 * What runs (all on THIS machine, nothing reaches Groq, Gemini or Langfuse):
 *   - the BUILT gateway (dist/main.js) as a child process, on a free port;
 *   - the production worker wiring (createResearchWorker) in this process,
 *     with the real Groq client pointed at the fake Groq API, which answers
 *     after `--latency` ms like a real model would;
 *   - the TEST database (research_engine_test) and Redis database 1, with the
 *     same guards as the integration tests (10.2). Both are wiped at the start
 *     and the end: the dev database and Redis db 0 are never touched.
 *
 * Phase 1, the API limit: 100 POSTs in a burst against the gateway's real
 *   per-IP limit (5 per minute). Expect 5 × 202 and 95 × 429.
 * Phase 2, the queue: the API limit lifted, 100 POSTs, and a timeline of the
 *   queue while the worker drains it. Throughput is capped by the LOWER of
 *   the worker's limiter (max starts per duration, queue-wide) and its
 *   concurrency (Little's law: slots / time per job).
 *
 * Exits non-zero if a check fails.
 */
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getAiEnv, getChatModel, initLogging } from "@repo/ai-core";
import { startFakeLlmServer } from "@repo/ai-core/testing";
import { createDb, migrateDatabase } from "@repo/db";
import { RESEARCH_QUEUE } from "@repo/shared-types";
import autocannon from "autocannon";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { createCheckpointer } from "../../src/checkpointer.js";
import { createResearchWorker } from "../../src/research-worker.js";
import { createDatabaseIfMissing } from "../integration/global-setup.js";
import type { RunningGateway } from "../integration/harness.js";
import { createFakeEmbedder, startGateway, truncateAll } from "../integration/harness.js";
import { integrationEnvFrom } from "../integration/test-env.js";
import {
  bar,
  countStatuses,
  limiterViolation,
  percentile,
  throughputCeilings,
} from "./load-stats.js";

// --- Settings ----------------------------------------------------------------------

const { values: args } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    jobs: { type: "string", default: "100" },
    // autocannon's parallel HTTP connections (how many POSTs are in flight).
    connections: { type: "string", default: "10" },
    // The worker (same settings as WORKER_* in .env).
    concurrency: { type: "string", default: "5" },
    "rate-max": { type: "string", default: "15" },
    "rate-ms": { type: "string", default: "5000" },
    // How long the fake LLM takes to answer each call.
    latency: { type: "string", default: "1000" },
    // How many jobs get a 429 from the fake LLM on their first call.
    "provider-429": { type: "string", default: "0" },
    // Keep the processor's per-step log lines ("[job …] step: analyst #1").
    verbose: { type: "boolean", default: false },
  },
});
const int = (name: keyof typeof args, min: number): number => {
  const value = Number(args[name]);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`--${name} must be an integer >= ${min} (got ${String(args[name])})`);
  }
  return value;
};
const JOBS = int("jobs", 1);
const CONNECTIONS = int("connections", 1);
const CONCURRENCY = int("concurrency", 1);
const RATE_MAX = int("rate-max", 1);
const RATE_MS = int("rate-ms", 1000);
const LATENCY_MS = int("latency", 0);
const PROVIDER_429 = int("provider-429", 0);
// Phase 1 uses the gateway's real defaults, set explicitly so the expected
// count doesn't depend on them.
const API_LIMIT = 5;
const API_WINDOW_MS = 60_000;

// Only the database and Redis URLs are read from .env; no API key is used.
try {
  process.loadEnvFile(fileURLToPath(new URL("../../../../.env", import.meta.url)));
} catch {
  // no .env: the URLs come from the environment
}
const env = integrationEnvFrom(process.env); // refuses anything but *_test and Redis db ≥ 1

// The processor logs every step of every job (11.3: structured, at `info`):
// right for one job in dev, but 500+ lines here would bury the timeline.
// Only warnings and errors unless --verbose.
initLogging({ service: "load-test", level: args.verbose ? "info" : "warn", format: "pretty" });

const clock = () => new Date().toTimeString().slice(0, 8);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const seconds = (ms: number | null) => (ms === null ? "-" : `${(ms / 1000).toFixed(2)}s`);

// --- Set up ---------------------------------------------------------------------------

console.log(`🏋️  load test: ${JOBS} jobs, ${CONNECTIONS} connections`);
console.log(
  `   worker: concurrency ${CONCURRENCY}, limiter ${RATE_MAX} starts / ${RATE_MS / 1000}s, ` +
    `fake LLM latency ${LATENCY_MS} ms` +
    (PROVIDER_429 ? `, ${PROVIDER_429} job(s) get a provider 429` : ""),
);
console.log(
  `   data: ${new URL(env.databaseUrl).pathname.slice(1)} + Redis db ${new URL(env.redisUrl).pathname.slice(1)} (wiped before and after)\n`,
);

await createDatabaseIfMissing(env.databaseUrl);
await migrateDatabase(env.databaseUrl);
const { db, pool } = createDb(env.databaseUrl, { maxConnections: CONCURRENCY + 4 });
const redis = new Redis(env.redisUrl, { maxRetriesPerRequest: null, connectionName: "load-test" });
const checkpointer = await createCheckpointer(pool);
await truncateAll(pool);
await redis.flushdb();

const fake = await startFakeLlmServer({ log: false, latencyMs: LATENCY_MS });
const queue = new Queue(RESEARCH_QUEUE, { connection: redis });

// The production wiring, with the real Groq client aimed at the fake API (a
// fake key: nothing can reach Groq) and hash-based embeddings (no Gemini).
const worker = createResearchWorker({
  db,
  redis,
  checkpointer,
  chatModel: getChatModel(
    {},
    getAiEnv({ LLM_PROVIDER: "groq", GROQ_API_KEY: "fake-key", GROQ_BASE_URL: fake.url }),
  ),
  embedder: createFakeEmbedder(),
  settings: {
    FAKE_FAILURE_RATE: 0,
    WORKER_CONCURRENCY: CONCURRENCY,
    WORKER_RATE_MAX: RATE_MAX,
    WORKER_RATE_DURATION_MS: RATE_MS,
    CACHE_TTL_SECONDS: 3600,
    LLM_TIMEOUT_MS: 30_000,
  },
});
let starts: number[] = [];
const attemptErrors = new Map<string, number>();
worker.on("active", () => starts.push(Date.now()));
worker.on("failed", (_job, err) =>
  attemptErrors.set(err.message, (attemptErrors.get(err.message) ?? 0) + 1),
);
worker.on("error", (err) => console.error(`worker error: ${err.message}`));
void worker.run();

const checks: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

// --- Helpers ---------------------------------------------------------------------------

let jobNumber = 0;
/** A different question every time, so no job is answered from the exact cache. */
function nextQuery(markFor429: (n: number) => boolean): string {
  const n = ++jobNumber;
  return (
    `Load test job ${n}: how does retrieval-augmented generation reduce hallucinations?` +
    (markFor429(n) ? " [simulate:429]" : "")
  );
}

/** autocannon passes response headers as a flat [name, value, ...] list. */
function header(headers: unknown, name: string): string | undefined {
  if (Array.isArray(headers)) {
    const i = headers.findIndex((h, idx) => idx % 2 === 0 && String(h).toLowerCase() === name);
    return i >= 0 ? String(headers[i + 1]) : undefined;
  }
  if (headers && typeof headers === "object") {
    return (headers as Record<string, string | undefined>)[name];
  }
  return undefined;
}

/** Fires `count` POST /jobs through autocannon. */
async function sendJobs(
  gateway: RunningGateway,
  count: number,
  markFor429 = (_n: number) => false,
) {
  const statuses: number[] = [];
  let retryAfter: string | undefined;
  const result = await autocannon({
    url: `${gateway.url}/jobs`,
    connections: Math.min(CONNECTIONS, count),
    amount: count,
    method: "POST",
    headers: { "content-type": "application/json" },
    requests: [
      {
        // Called for every request: a fresh body each time.
        setupRequest: (req) => ({ ...req, body: JSON.stringify({ query: nextQuery(markFor429) }) }),
        onResponse: (status, _body, _context, headers) => {
          statuses.push(status);
          if (status === 429) retryAfter ??= header(headers, "retry-after");
        },
      },
    ],
  });
  return { result, statuses, counts: countStatuses(statuses), retryAfter };
}

type Counts = Record<
  "wait" | "prioritized" | "active" | "delayed" | "completed" | "failed",
  number
>;
const jobCounts = async (): Promise<Counts> =>
  (await queue.getJobCounts(
    "wait",
    "prioritized",
    "active",
    "delayed",
    "completed",
    "failed",
  )) as Counts;

/** Polls until `done` jobs have finished (completed or failed), or the deadline. */
async function waitForFinished(done: number, timeoutMs: number, onSample?: (c: Counts) => void) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const counts = await jobCounts();
    onSample?.(counts);
    if (counts.completed + counts.failed >= done) return counts;
    if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(counts)}`);
    await sleep(250);
  }
}

/**
 * Phase 2 starts with fresh limits:
 *  - the throttler's keys: phase 1 leaves a 60 s block behind;
 *  - the worker limiter's counter. Phase 1's jobs opened a window that is
 *    still running, and phase 2 would get its remaining starts ON TOP of a
 *    fresh window (seen in the first run: 20 starts in the first 4 s, then
 *    exactly 15 per window), so the limiter check would be measuring phase 1.
 */
async function resetLimits(): Promise<void> {
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", "throttle:*", "COUNT", 100);
    if (keys.length) await redis.del(...keys);
    cursor = next;
  } while (cursor !== "0");
  await redis.del(queue.keys.limiter!);
}

// --- Run ------------------------------------------------------------------------------------

let gateway: RunningGateway | undefined;
try {
  // Phase 1: the API rate limit ---------------------------------------------------------
  console.log(`── Phase 1: the API limit (${API_LIMIT} jobs / ${API_WINDOW_MS / 1000}s per IP) ──`);
  gateway = await startGateway({
    ...env,
    extra: { JOBS_RATE_LIMIT: String(API_LIMIT), JOBS_RATE_WINDOW_MS: String(API_WINDOW_MS) },
  });
  const burst = await sendJobs(gateway, JOBS);
  const accepted1 = burst.counts["202"] ?? 0;
  console.log(
    `   ${JOBS} POSTs in ${burst.result.duration.toFixed(1)}s: ` +
      Object.entries(burst.counts)
        .map(([status, n]) => `${n} × ${status}`)
        .join(", ") +
      (burst.retryAfter ? ` (Retry-After: ${burst.retryAfter}s)` : ""),
  );
  check(
    "phase 1: the API limit let exactly its quota through",
    accepted1 === Math.min(API_LIMIT, JOBS) &&
      (burst.counts["429"] ?? 0) === JOBS - accepted1 &&
      burst.result.errors === 0,
    `${accepted1} accepted, ${burst.counts["429"] ?? 0} × 429, ${burst.result.errors} errors`,
  );
  // Let its accepted jobs finish, so phase 2 starts from an idle queue.
  await waitForFinished(accepted1, 120_000);
  await gateway.stop();
  gateway = undefined;
  await resetLimits();

  // Phase 2: the queue -----------------------------------------------------------------
  console.log(`\n── Phase 2: ${JOBS} jobs into the queue (API limit lifted) ──`);
  gateway = await startGateway({ ...env, extra: { JOBS_RATE_LIMIT: "1000000" } });
  console.log(`   live view: ${gateway.url}/admin/queues (Bull Board, while this runs)`);
  const baseline = await jobCounts();
  const finishedBefore = baseline.completed + baseline.failed;
  starts = [];
  const phaseStart = Date.now();
  // Every Nth job gets the 429 marker, spread through the run.
  const every = PROVIDER_429 > 0 ? Math.max(1, Math.floor(JOBS / PROVIDER_429)) : 0;
  const firstPhase2Job = jobNumber + 1;
  const marked = (n: number) =>
    every > 0 && (n - firstPhase2Job) % every === 0 && (n - firstPhase2Job) / every < PROVIDER_429;

  // The timeline: one line per second while the queue drains.
  const samples: (Counts & { t: number })[] = [];
  let lastLine = -1;
  const sample = (c: Counts) => {
    const t = Date.now() - phaseStart;
    samples.push({ ...c, t });
    const second = Math.floor(t / 1000);
    if (second === lastLine) return;
    lastLine = second;
    const waiting = c.wait + c.prioritized;
    const done = c.completed + c.failed - finishedBefore;
    console.log(
      `   ${String(second).padStart(3)}s │ waiting ${bar(waiting, JOBS, 25)} ${String(waiting).padStart(3)} ` +
        `│ active ${c.active} │ delayed ${c.delayed} │ done ${String(done).padStart(3)}`,
    );
  };
  // autocannon runs in the background while the timeline samples the queue.
  const sending = sendJobs(gateway, JOBS, marked);
  let sent: Awaited<typeof sending> | undefined;
  void sending.then((s) => (sent = s));
  while (!sent) {
    sample(await jobCounts());
    await sleep(250);
  }
  const accepted2 = sent.counts["202"] ?? 0;
  const expectedSeconds = JOBS / Math.min(RATE_MAX / (RATE_MS / 1000), CONCURRENCY);
  const end = await waitForFinished(
    finishedBefore + accepted2,
    Math.max(60_000, expectedSeconds * 3_000 + PROVIDER_429 * 10_000 + 30_000),
    sample,
  );
  sample(end);
  console.log(`   ${clock()} drained`);

  // --- Measurements ---
  const finished = (await queue.getJobs(["completed", "failed"], 0, -1)).filter(
    (j) => j.timestamp >= phaseStart,
  );
  const waitMs = finished.map((j) => (j.processedOn ?? 0) - j.timestamp);
  const processingMs = finished.map((j) => (j.finishedOn ?? 0) - (j.processedOn ?? 0));
  const firstStart = Math.min(...finished.map((j) => j.processedOn ?? Infinity));
  const lastFinish = Math.max(...finished.map((j) => j.finishedOn ?? 0));
  const drainSeconds = (lastFinish - firstStart) / 1000;
  const throughput = finished.length / drainSeconds;
  const medianProcessing = percentile(processingMs, 50) ?? 0;
  const ceilings = throughputCeilings({
    concurrency: CONCURRENCY,
    rateMax: RATE_MAX,
    rateDurationMs: RATE_MS,
    processingMs: medianProcessing,
  });
  const maxWaiting = Math.max(...samples.map((s) => s.wait + s.prioritized));
  const maxActive = Math.max(...samples.map((s) => s.active));
  const { rows } = await pool.query<{ status: string; n: number }>(
    "SELECT status, count(*)::int AS n FROM jobs GROUP BY status ORDER BY status",
  );
  const dbStatus = Object.fromEntries(rows.map((r) => [r.status, r.n]));

  console.log(`
── Results ──
   HTTP (POST /jobs)   ${accepted2}/${JOBS} accepted, latency p50 ${sent.result.latency.p50} ms, p99 ${sent.result.latency.p99} ms, max ${sent.result.latency.max} ms
   queue depth         peak ${maxWaiting} waiting, peak ${maxActive} active (concurrency ${CONCURRENCY})
   time in queue       p50 ${seconds(percentile(waitMs, 50))}, p95 ${seconds(percentile(waitMs, 95))}, max ${seconds(Math.max(...waitMs))}   ← what a user waits before work starts
   processing          p50 ${seconds(medianProcessing)}, p95 ${seconds(percentile(processingMs, 95))}
   throughput          ${throughput.toFixed(2)} jobs/s (${finished.length} jobs in ${drainSeconds.toFixed(1)}s)
   ceilings            limiter ${ceilings.limiter.toFixed(2)}/s (${RATE_MAX} per ${RATE_MS / 1000}s), concurrency ${ceilings.concurrency.toFixed(2)}/s (${CONCURRENCY} ÷ ${seconds(medianProcessing)})
   bottleneck          ${
     throughput < 0.8 * Math.min(ceilings.limiter, ceilings.concurrency)
       ? "neither ceiling: the queue sat idle (a provider 429 pauses EVERY job for its Retry-After)"
       : ceilings.bottleneck === "limiter"
         ? "limiter: more concurrency would change nothing; raise the limiter (if the LLM quota allows)"
         : "concurrency: the limiter has headroom; more concurrency or faster jobs would help"
   }
   failed attempts     ${[...attemptErrors].map(([m, n]) => `${n} × ${m}`).join("; ") || "none"}
   Postgres jobs       ${JSON.stringify(dbStatus)}`);

  // --- Checks ---
  check(
    "phase 2: every POST accepted",
    accepted2 === JOBS && sent.result.errors === 0,
    `${accepted2}/${JOBS}, ${sent.result.errors} errors`,
  );
  check(
    "every accepted job completed (BullMQ)",
    end.failed === 0 && finished.length === accepted2,
    `${finished.length} finished, ${end.failed} failed`,
  );
  check(
    "every job row completed (Postgres)",
    dbStatus.completed === accepted1 + accepted2 && rows.length === 1,
    JSON.stringify(dbStatus),
  );
  check(
    "never more active jobs than the concurrency",
    maxActive <= CONCURRENCY,
    `peak ${maxActive} (sampled every 250 ms)`,
  );
  const violation = limiterViolation(starts, RATE_MAX, RATE_MS);
  check(
    "job starts never beat the limiter",
    violation === null,
    violation
      ? `${violation.started} starts by ${violation.at} ms, allowed ${violation.allowed}`
      : `${starts.length} starts`,
  );
  check(
    "throughput at or under the lower ceiling",
    throughput <= Math.min(ceilings.limiter, ceilings.concurrency) * 1.15 + 0.2,
    `${throughput.toFixed(2)} vs ${Math.min(ceilings.limiter, ceilings.concurrency).toFixed(2)} jobs/s`,
  );
} catch (err) {
  check("the run itself", false, (err as Error).message);
  if (gateway) console.error(`\n--- gateway output ---\n${gateway.output()}`);
} finally {
  await worker.close();
  await gateway?.stop();
  await fake.close();
  await queue.close();
  // Leave the test database and Redis db empty, as the integration tests do.
  await truncateAll(pool);
  await redis.flushdb();
  await redis.quit();
  await pool.end();
}

console.log("\n── Checks ──");
for (const c of checks) console.log(`   ${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`);
if (checks.some((c) => !c.ok)) {
  console.log("\n❌ load test failed");
  process.exitCode = 1;
} else {
  console.log("\n✅ load test passed (test data cleaned up)");
}
