// pnpm verify:errors
// runs the real processor against the fake llm on a scratch queue. jobs run
// concurrently, so the 429's queue-wide pause also delays the other retries.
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
  // attemptsMade includes the successful attempt
  expectAttempts: number;
  check?: (gapMs: number | undefined, error: string | null) => string | null; // null = OK
}
const retryAfterMs = FAKE_RETRY_AFTER_SECONDS * 1000;
const scenarios: Scenario[] = [
  {
    mode: "429",
    expectStatus: "completed",
    expectStarts: 2,
    expectAttempts: 1, // rate-limit waits don't spend an attempt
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
    // usually ~7 s, not 2 s, because the 429 job paused the queue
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
  // repaired inside the plan call, so no retry
  { mode: "schema", expectStatus: "completed", expectStarts: 1, expectAttempts: 1 },
];

const env = loadEnv(workerEnvSchema);
const fake = await startFakeLlmServer();
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 6 });
const checkpointer = await createCheckpointer(pool);
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const queueName = `research-verify-${Date.now()}`;
const queue = new Queue<ResearchJobData>(queueName, { connection: redis });

const model = getChatModel(
  {},
  { ...env, LLM_PROVIDER: "groq", GROQ_API_KEY: "fake-key", GROQ_BASE_URL: fake.url },
);
const worker = new Worker<ResearchJobData, void, typeof RESEARCH_JOB>(
  queueName,
  createResearchProcessor(db, createEventEmitter(db, redis), {
    fakeFailureRate: 0,
    rateLimit: (ms): Promise<void> => worker.rateLimit(ms),
    checkpointer,
    // only the plan call hits the fake llm; search finds nothing so the later agents make no llm calls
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
    maxStartedAttempts: MAX_STARTED_ATTEMPTS,
    settings: { backoffStrategy: providerAwareBackoff() },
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
    await queue.add(RESEARCH_JOB, { jobId: row.id }, { ...RESEARCH_JOB_OPTIONS, jobId: row.id });
  }

  const deadline = Date.now() + 90_000;
  for (;;) {
    const rows = await db.select({ status: jobs.status }).from(jobs).where(inArray(jobs.id, ids));
    if (rows.every((r) => r.status === "completed" || r.status === "failed")) break;
    if (Date.now() > deadline) throw new Error("jobs didn't finish within 90 s");
    await new Promise((r) => setTimeout(r, 500));
  }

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
      attempts: bull?.attemptsMade,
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
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  if (ids.length) await db.delete(jobs).where(inArray(jobs.id, ids));
  // checkpoints have no fk to jobs, so they don't cascade
  for (const id of ids) await checkpointer.deleteThread(id);
  await redis.quit();
  await pool.end();
  await fake.close();
  console.log(`\n🧹 cleaned up: ${ids.length} job rows, scratch queue ${queueName}`);
}
