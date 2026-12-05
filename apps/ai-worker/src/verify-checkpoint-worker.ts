/**
 * Phase 7.6: the worker that `verify-checkpoint.ts` starts, and KILLS, as a
 * child process. It is main.ts on a SCRATCH queue (argv[2]): the real agents,
 * processor, Postgres checkpointer, retry and rate-limit settings, so the
 * user's own worker never sees the test job. No Langfuse (a hard kill loses
 * unsent spans anyway).
 *
 * Not meant to be run by hand.
 */
import { createEmbedder, getChatModel } from "@repo/ai-core";
import { loadEnv } from "@repo/config/env";
import { createDb } from "@repo/db";
import type { RESEARCH_JOB, ResearchJobData } from "@repo/shared-types";
import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { createAnalyst } from "./agents/analyst.js";
import { createCritic } from "./agents/critic.js";
import { createResearcher, researchToolsFor } from "./agents/researcher.js";
import { createCheckpointer } from "./checkpointer.js";
import { workerEnvSchema } from "./env.js";
import { createEventEmitter } from "./events.js";
import { createResearchProcessor } from "./processor.js";
import { MAX_STARTED_ATTEMPTS, providerAwareBackoff } from "./retry.js";
import { createSummariser } from "./steps/summarise.js";

const queueName = process.argv[2];
if (!queueName?.startsWith("research-checkpoint-")) {
  console.error("usage: verify-checkpoint-worker.ts <research-checkpoint-* queue>");
  process.exit(2);
}

const env = loadEnv(workerEnvSchema);
const model = getChatModel({}, env);
const embedder = createEmbedder({ env });
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 4 });
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const checkpointer = await createCheckpointer(pool);

const worker: Worker<ResearchJobData, void, typeof RESEARCH_JOB> = new Worker(
  queueName,
  createResearchProcessor(db, createEventEmitter(db, redis), {
    fakeFailureRate: 0,
    rateLimit: (ms): Promise<void> => worker.rateLimit(ms),
    checkpointer,
    createAgents: (usageFor, { weakFirstDraft }) => ({
      researcher: createResearcher({
        model,
        summarise: createSummariser(model, { timeoutMs: env.LLM_TIMEOUT_MS }),
        tools: researchToolsFor(db, embedder),
        timeoutMs: env.LLM_TIMEOUT_MS,
        onUsage: usageFor("researcher"),
      }),
      analyst: createAnalyst({
        model,
        timeoutMs: env.LLM_TIMEOUT_MS,
        onUsage: usageFor("analyst"),
        weakFirstDraft,
      }),
      critic: createCritic({ model, timeoutMs: env.LLM_TIMEOUT_MS, onUsage: usageFor("critic") }),
    }),
  }),
  {
    connection: redis,
    // BullMQ's defaults, as in main.ts: a job's lock lasts 30 s (renewed
    // every 15 s while its worker is alive), and the stalled-job check runs
    // every 30 s. So after a kill, the next worker takes the job back within
    // about 30–90 s.
    maxStartedAttempts: MAX_STARTED_ATTEMPTS,
    settings: { backoffStrategy: providerAwareBackoff() },
  },
);
worker.on("active", (job) => console.log(`[job ${job.id}] active`));
worker.on("stalled", (id) => console.log(`[job ${id}] stalled → back to wait`));
worker.on("failed", (_job, err) => console.log(`attempt failed: ${err.message}`));
worker.on("error", (err) => console.error("worker error:", err.message));
console.log(`ready (pid ${process.pid})`);

// The parent ends worker 2 politely (a message on stdin), worker 1 with a kill.
process.stdin.on("data", () => {
  void (async () => {
    await worker.close();
    await redis.quit();
    await pool.end();
    process.exit(0);
  })();
});
