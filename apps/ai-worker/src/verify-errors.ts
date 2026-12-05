/**
 * Phase 5.5 "Done when": a simulated 429 is retried, and a simulated 400
 * fails immediately. Run with `pnpm verify:errors` from the repo root.
 *
 * Runs the REAL pipeline (processor, error classification, provider-aware
 * backoff, Postgres, Redis/BullMQ) against the fake Groq server, on a
 * SCRATCH queue, so the user's running worker never sees these jobs. Needs no
 * .env change and no restart. Everything it creates is deleted at the end.
 *
 * Scenario (marker in the query)   expected
 *   [simulate:429]      the QUEUE pauses for ≥ Retry-After (7 s), then the job
 *                       completes. Phase 7.4: the wait spends NO attempt.
 *   [simulate:500]      503 → retried after ≥ the exponential 2 s, then completes
 *   [simulate:timeout]  no answer → aborted at the timeout, retried, completes
 *   [simulate:400]      fails at once: 1 attempt, no retry
 *   [simulate:schema]   Groq rejects the answer against the schema (400 with
 *                       failed_generation): REPAIRED inside the same call,
 *                       so the job completes in 1 attempt, 1 start (8.2 fix)
 *
 * The 4 jobs run at the same time, so the 429's queue-wide pause also holds
 * back the other retries (500, timeout): their gaps are ~7 s too. That is the
 * point of a queue-wide pause: the provider's limit is per account.
 */
import { getChatModel } from "@repo/ai-core";
import { FAKE_RETRY_AFTER_SECONDS, startFakeLlmServer } from "@repo/ai-core/testing";
import { loadEnv } from "@repo/config/env";
import { createDb, jobEvents, jobs } from "@repo/db";
import { RESEARCH_JOB, RESEARCH_JOB_OPTIONS } from "@repo/shared-types";
import type { ResearchJobData } from "@repo/shared-types";
import { Queue, Worker } from "bullmq";
import { and, eq, inArray } from "drizzle-orm";
import { Redis } from "ioredis";
import { workerEnvSchema } from "./env.js";
import { createAnalyst } from "./agents/analyst.js";
import { createCritic } from "./agents/critic.js";
import { createResearcher } from "./agents/researcher.js";
import { createCheckpointer } from "./checkpointer.js";
import { createEventEmitter } from "./events.js";
import { createResearchProcessor } from "./processor.js";
import { MAX_STARTED_ATTEMPTS, providerAwareBackoff } from "./retry.js";
import { createSummariser } from "./steps/summarise.js";

const TIMEOUT_MS = 3_000; // short, so the timeout scenario doesn't take 30 s

interface Scenario {
  mode: "429" | "500" | "timeout" | "400" | "schema";
  expectStatus: "completed" | "failed";
  expectStarts: number; // researcher step_started events
  /** BullMQ attemptsMade at the end (it counts the successful attempt too). */
  expectAttempts: number;
  check?: (gapMs: number | undefined, error: string | null) => string | null; // null = OK
}
const retryAfterMs = FAKE_RETRY_AFTER_SECONDS * 1000;
const scenarios: Scenario[] = [
  {
    mode: "429",
    expectStatus: "completed",
    expectStarts: 2,
    expectAttempts: 1, // 7.4: the rate-limit wait didn't count as an attempt
    check: (gap) =>
      gap !== undefined && gap >= retryAfterMs
        ? null
        : `retried after ${gap} ms, sooner than Retry-After ${retryAfterMs} ms`,
  },
  {
    mode: "500",
    expectStatus: "completed",
    expectStarts: 2,
    expectAttempts: 2,
    // At least the exponential 2 s. Usually ~7 s here: the 429 job paused the queue.
    check: (gap) =>
      gap !== undefined && gap >= 2_000
        ? null
        : `retried after ${gap} ms, sooner than the 2 s exponential backoff`,
  },
  { mode: "timeout", expectStatus: "completed", expectStarts: 2, expectAttempts: 2 },
  {
    mode: "400",
    expectStatus: "failed",
    expectStarts: 1,
    expectAttempts: 1,
    check: (_gap, error) =>
      error?.startsWith("LLM bad_request 400") ? null : `unexpected error: ${error}`,
  },
  // A schema rejection is an invalid ANSWER, not a bad request: the repair
  // loop fixes it inside the plan call, with no retry and no second start.
  { mode: "schema", expectStatus: "completed", expectStarts: 1, expectAttempts: 1 },
];

// --- Set up: fake LLM, DB, Redis, scratch queue, worker ---------------------
const env = loadEnv(workerEnvSchema);
const fake = await startFakeLlmServer();
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 6 });
const checkpointer = await createCheckpointer(pool);
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const queueName = `research-verify-${Date.now()}`;
const queue = new Queue<ResearchJobData>(queueName, { connection: redis });

// The real factory, pointed at the fake (with a fake key: nothing reaches Groq).
const model = getChatModel(
  {},
  { ...env, LLM_PROVIDER: "groq", GROQ_API_KEY: "fake-key", GROQ_BASE_URL: fake.url },
);
const worker = new Worker<ResearchJobData, void, typeof RESEARCH_JOB>(
  queueName,
  createResearchProcessor(db, createEventEmitter(db, redis), {
    fakeFailureRate: 0,
    // 7.4: a 429 pauses the whole queue and doesn't spend an attempt.
    // (`worker` is assigned by the time a job runs.)
    rateLimit: (ms): Promise<void> => worker.rateLimit(ms),
    checkpointer, // 7.6: the real Postgres one, as in main.ts
    // Only the PLAN call reaches the fake LLM (the [simulate:*] marker is in
    // the query). Search finds nothing, so the Researcher skips its notes
    // call, the Analyst writes the "nothing found" report without one, and
    // the Critic passes it without one too.
    createAgents: (usageFor) => ({
      researcher: createResearcher({
        model,
        summarise: createSummariser(model, { timeoutMs: TIMEOUT_MS }),
        tools: {
          ingest: () => Promise.reject(new Error("no URL in these jobs")),
          search: async (queries) => queries.map(() => []),
        },
        timeoutMs: TIMEOUT_MS,
        onUsage: usageFor("researcher"),
      }),
      analyst: createAnalyst({ model, timeoutMs: TIMEOUT_MS, onUsage: usageFor("analyst") }),
      critic: createCritic({ model, timeoutMs: TIMEOUT_MS, onUsage: usageFor("critic") }),
    }),
  }),
  {
    connection: redis,
    concurrency: scenarios.length,
    // 7.4: caps rate-limit waits, which don't count as attempts (see retry.ts).
    maxStartedAttempts: MAX_STARTED_ATTEMPTS,
    settings: { backoffStrategy: providerAwareBackoff() }, // as in main.ts
  },
);
worker.on("failed", (job, err) => {
  if (job) console.log(`  [worker] ${job.data.jobId.slice(0, 8)} attempt failed: ${err.message}`);
});

const ids: string[] = [];
try {
  console.log(`🧪 fake LLM on ${fake.url}, scratch queue "${queueName}"\n`);
  const runTag = Date.now().toString(36);
  for (const s of scenarios) {
    const [row] = await db
      .insert(jobs)
      .values({ query: `[simulate:${s.mode}] verify-errors ${runTag}` })
      .returning({ id: jobs.id });
    if (!row) throw new Error("insert returned no row");
    ids.push(row.id);
    // Same options the gateway puts on real jobs.
    await queue.add(RESEARCH_JOB, { jobId: row.id }, { ...RESEARCH_JOB_OPTIONS, jobId: row.id });
  }

  // --- Wait for every job to finish (completed or failed) -------------------
  const deadline = Date.now() + 90_000;
  for (;;) {
    const rows = await db.select({ status: jobs.status }).from(jobs).where(inArray(jobs.id, ids));
    if (rows.every((r) => r.status === "completed" || r.status === "failed")) break;
    if (Date.now() > deadline) throw new Error("jobs didn't finish within 90 s");
    await new Promise((r) => setTimeout(r, 500));
  }

  // --- Check each scenario ----------------------------------------------------
  let failures = 0;
  const table = [];
  for (const [i, s] of scenarios.entries()) {
    const id = ids[i]!;
    const [row] = await db
      .select({ status: jobs.status, error: jobs.error })
      .from(jobs)
      .where(eq(jobs.id, id));
    const researcherStarts = (
      await db
        .select({ at: jobEvents.createdAt, payload: jobEvents.payload })
        .from(jobEvents)
        .where(and(eq(jobEvents.jobId, id), eq(jobEvents.type, "step_started")))
    )
      .filter((e) => e.payload.step === "researcher")
      .map((e) => e.at.getTime())
      .sort((a, b) => a - b);
    const gap =
      researcherStarts.length >= 2 ? researcherStarts[1]! - researcherStarts[0]! : undefined;
    const bull = await queue.getJob(id);
    const state = bull ? await bull.getState() : "missing";

    const problems = [
      row?.status !== s.expectStatus && `status ${row?.status}, expected ${s.expectStatus}`,
      researcherStarts.length !== s.expectStarts &&
        `${researcherStarts.length} researcher starts, expected ${s.expectStarts}`,
      bull?.attemptsMade !== s.expectAttempts &&
        `${bull?.attemptsMade} attempts used, expected ${s.expectAttempts}`,
      s.check?.(gap, row?.error ?? null),
    ].filter(Boolean);
    if (problems.length) failures++;

    table.push({
      scenario: s.mode,
      "job status": row?.status,
      "BullMQ state": state,
      attempts: bull?.attemptsMade, // BullMQ counts every attempt, the successful one too
      "researcher starts": researcherStarts.length,
      "retry gap": gap === undefined ? "-" : `${(gap / 1000).toFixed(1)} s`,
      result: problems.length ? `❌ ${problems.join("; ")}` : "✅",
    });
    if (s.expectStatus === "failed") console.log(`\n  ${s.mode} job error: ${row?.error}`);
  }

  console.log("");
  console.table(table);
  if (failures === 0) {
    console.log(
      "\n✅ Retryable errors (429, 503, timeout) were retried, the 429 no sooner than its" +
        " Retry-After and without spending an attempt; the 400 failed at once without using its retries;" +
        " the provider's schema rejection was repaired inside the call.",
    );
  } else {
    console.log(`\n❌ ${failures} scenario(s) behaved unexpectedly`);
    process.exitCode = 1;
  }
} finally {
  // --- Clean up everything this run created -----------------------------------
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  if (ids.length) await db.delete(jobs).where(inArray(jobs.id, ids)); // events cascade
  // 7.6: LangGraph's saved states have no foreign key to `jobs` (the failed
  // 400 job keeps its own, for a manual retry): delete them explicitly.
  for (const id of ids) await checkpointer.deleteThread(id);
  await redis.quit();
  await pool.end();
  await fake.close();
  console.log(`\n🧹 cleaned up: ${ids.length} job rows, scratch queue ${queueName}`);
}
