import type { BaseCheckpointSaver } from "@langchain/langgraph";
import type { Embedder, Logger, getChatModel } from "@repo/ai-core";
import type { Database } from "@repo/db";
import { RESEARCH_QUEUE, ResearchJobDataSchema } from "@repo/shared-types";
import type { RESEARCH_JOB, ResearchJobData } from "@repo/shared-types";
import { Worker } from "bullmq";
import type { Redis } from "ioredis";
import { createAnalyst } from "./agents/analyst.js";
import { createCritic } from "./agents/critic.js";
import { createResearcher, researchToolsFor } from "./agents/researcher.js";
import { createCacheWriter } from "./cache-writer.js";
import type { WorkerEnv } from "./env.js";
import { createEventEmitter } from "./events.js";
import { createResearchProcessor, recordFailure } from "./processor.js";
import { MAX_STARTED_ATTEMPTS, errorMessage, providerAwareBackoff } from "./retry.js";
import { createSummariser } from "./steps/summarise.js";

/**
 * Everything the research worker is built from. main.ts passes the real
 * ones (Groq, Gemini, the .env settings); the integration tests (10.2) pass a
 * scripted model and a fake embedder. Same wiring, different parts: that's
 * why this lives here and not inline in main.ts, which reads the environment
 * and exits on errors, so a test can't import it.
 */
export interface ResearchWorkerDeps {
  db: Database;
  /** Commands, PUBLISH and BullMQ. Must have `maxRetriesPerRequest: null`. Caller-owned. */
  redis: Redis;
  /** Where LangGraph saves each job's state after every node (7.6). */
  checkpointer: BaseCheckpointSaver;
  /** One instance shared by all jobs: it holds no per-request state. */
  chatModel: ReturnType<typeof getChatModel>;
  embedder: Embedder;
  settings: Pick<
    WorkerEnv,
    | "FAKE_FAILURE_RATE"
    | "WORKER_CONCURRENCY"
    | "WORKER_RATE_MAX"
    | "WORKER_RATE_DURATION_MS"
    | "CACHE_TTL_SECONDS"
    | "LLM_TIMEOUT_MS"
  >;
  /** Where the cache writer logs. Default: console. */
  log?: Pick<Logger, "info" | "warn">;
}

/**
 * The BullMQ worker for the `research` queue, NOT started (`autorun: false`):
 * attach listeners, then call `run()`. The caller closes it, and its own
 * Redis client and pool.
 */
export function createResearchWorker({
  db,
  redis,
  checkpointer,
  chatModel,
  embedder,
  settings,
  log,
}: ResearchWorkerDeps): Worker<ResearchJobData, void, typeof RESEARCH_JOB> {
  // `redis` also PUBLISHes the progress events. Publishing is an ordinary
  // command, so the shared connection is fine; only SUBSCRIBE needs its own.
  const emit = createEventEmitter(db, redis);
  const timeoutMs = settings.LLM_TIMEOUT_MS;

  // BullMQ duplicates `redis` for its blocking connection and closes that copy
  // itself. `redis` stays the caller's to close.
  const worker = new Worker<ResearchJobData, void, typeof RESEARCH_JOB>(
    RESEARCH_QUEUE,
    createResearchProcessor(db, emit, {
      fakeFailureRate: settings.FAKE_FAILURE_RATE,
      // 7.4: a 429 pauses the whole queue and doesn't spend an attempt.
      // (`worker` is assigned by the time a job runs.)
      rateLimit: (ms): Promise<void> => worker.rateLimit(ms),
      checkpointer,
      // 8.1/8.2: completed, Critic-passed reports answer identical (Redis) and
      // similar (pgvector) requests for the TTL.
      cacheResult: createCacheWriter({ redis, db, ttlSeconds: settings.CACHE_TTL_SECONDS, log }),
      // The real agents (7.2–7.4). Built per job, so each one records its
      // tokens against that job and its own step, and gets the job's demo options.
      createAgents: (usageFor, { weakFirstDraft }) => ({
        researcher: createResearcher({
          model: chatModel,
          summarise: createSummariser(chatModel, { timeoutMs }),
          tools: researchToolsFor(db, embedder),
          timeoutMs,
          onUsage: usageFor("researcher"),
        }),
        analyst: createAnalyst({
          model: chatModel,
          timeoutMs,
          onUsage: usageFor("analyst"),
          weakFirstDraft,
        }),
        critic: createCritic({ model: chatModel, timeoutMs, onUsage: usageFor("critic") }),
      }),
    }),
    {
      connection: redis,
      // Up to N jobs in flight in THIS process. It's a per-worker limit: two
      // worker processes with concurrency 3 run up to 6 jobs.
      concurrency: settings.WORKER_CONCURRENCY,
      // At most `max` job starts per `duration` ms, for the WHOLE queue. It's a
      // counter in Redis (bull:research:limiter), so every worker shares it.
      // Every start counts, retries and stall re-runs included. A worker that
      // hits the limit leaves jobs in `wait` and sleeps until the window ends.
      // Every worker should pass the same values.
      limiter: { max: settings.WORKER_RATE_MAX, duration: settings.WORKER_RATE_DURATION_MS },
      // Phase 5.5: implements the PROVIDER_AWARE_BACKOFF type the gateway puts
      // on every job: exponential, but never sooner than the provider's
      // Retry-After. Only the worker sees the error, so the strategy lives here.
      // 7.4: caps rate-limit waits, which don't count as attempts (see retry.ts).
      maxStartedAttempts: MAX_STARTED_ATTEMPTS,
      settings: { backoffStrategy: providerAwareBackoff() },
      // Don't start fetching in the constructor: the caller attaches its
      // listeners first, then calls run(), so the first job's events are seen too.
      autorun: false,
    },
  );

  // BACKSTOP. Usually the processor has already recorded the failure (it's
  // awaited there, so that's the main path). But BullMQ can fail a job
  // WITHOUT calling the processor: a job that stalled more than
  // `maxStalledCount` times is failed with "job stalled more than allowable
  // limit" the next time a worker picks it up. recordFailure is idempotent,
  // so calling it again after the processor did is a harmless no-op.
  // Fires after EVERY failed attempt; `finishedOn` is set only on the last.
  worker.on("failed", (job, err) => {
    if (!job || job.finishedOn === undefined) return;
    const data = ResearchJobDataSchema.safeParse(job.data);
    if (data.success) void recordFailure(emit, data.data.jobId, errorMessage(err));
  });

  return worker;
}
