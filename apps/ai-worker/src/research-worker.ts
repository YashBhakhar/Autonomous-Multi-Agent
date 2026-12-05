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

export interface ResearchWorkerDeps {
  db: Database;
  /** must have `maxRetriesPerRequest: null`; the caller closes it */
  redis: Redis;
  checkpointer: BaseCheckpointSaver;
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
  log?: Pick<Logger, "info" | "warn">;
}

// not started (autorun: false): attach listeners first, then call run()
export function createResearchWorker({
  db,
  redis,
  checkpointer,
  chatModel,
  embedder,
  settings,
  log,
}: ResearchWorkerDeps): Worker<ResearchJobData, void, typeof RESEARCH_JOB> {
  const emit = createEventEmitter(db, redis);
  const timeoutMs = settings.LLM_TIMEOUT_MS;

  const worker = new Worker<ResearchJobData, void, typeof RESEARCH_JOB>(
    RESEARCH_QUEUE,
    createResearchProcessor(db, emit, {
      fakeFailureRate: settings.FAKE_FAILURE_RATE,
      // pauses the whole queue on a 429; `worker` is assigned by the time a job runs
      rateLimit: (ms): Promise<void> => worker.rateLimit(ms),
      checkpointer,
      cacheResult: createCacheWriter({ redis, db, ttlSeconds: settings.CACHE_TTL_SECONDS, log }),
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
      concurrency: settings.WORKER_CONCURRENCY,
      // queue-wide: a counter in redis shared by every worker, retries and stall re-runs included
      limiter: { max: settings.WORKER_RATE_MAX, duration: settings.WORKER_RATE_DURATION_MS },
      // custom backoff type the gateway sets: exponential, but never sooner than retry-after.
      // rate-limit waits don't count as attempts, so they're capped separately (see retry.ts).
      maxStartedAttempts: MAX_STARTED_ATTEMPTS,
      settings: { backoffStrategy: providerAwareBackoff() },
      autorun: false,
    },
  );

  // backstop: bullmq can fail a job without calling the processor (stalled more than
  // maxStalledCount times). recordFailure is idempotent, so a repeat is a no-op.
  // fires after every attempt; finishedOn is only set on the last.
  worker.on("failed", (job, err) => {
    if (!job || job.finishedOn === undefined) return;
    const data = ResearchJobDataSchema.safeParse(job.data);
    if (data.success) void recordFailure(emit, data.data.jobId, errorMessage(err));
  });

  return worker;
}
