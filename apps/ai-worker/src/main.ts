import {
  ProviderConfigError,
  createEmbedder,
  getChatModel,
  initLogging,
  initTracing,
} from "@repo/ai-core";
import { loadEnv } from "@repo/config/env";
import { createDb } from "@repo/db";
import { MAINTENANCE_QUEUE, RESEARCH_QUEUE } from "@repo/shared-types";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { createCheckpointer } from "./checkpointer.js";
import { workerEnvSchema } from "./env.js";
import { createMaintenanceProcessor, scheduleMaintenance } from "./maintenance.js";
import { createResearchWorker } from "./research-worker.js";
import { logWorkerLifecycle } from "./worker-logs.js";

const env = loadEnv(workerEnvSchema);

const log = initLogging({
  service: "ai-worker",
  level: env.LOG_LEVEL,
  format: env.LOG_FORMAT,
  nodeEnv: env.NODE_ENV,
});
if (env.FAKE_FAILURE_RATE > 0) {
  log.warn(
    { fakeFailureRate: env.FAKE_FAILURE_RATE },
    "FAKE_FAILURE_RATE is set: the critic step will throw at random (before its LLM call)",
  );
}

// init before anything creates spans; a no-op without the langfuse keys
const tracing = initTracing(env);

// no in-process retries: a failed call fails the attempt and bullmq retries it with backoff
let chatModel: ReturnType<typeof getChatModel>;
let embedder: ReturnType<typeof createEmbedder>;
try {
  chatModel = getChatModel({}, env);
  embedder = createEmbedder({ env });
} catch (err) {
  if (!(err instanceof ProviderConfigError)) throw err;
  log.fatal(`${err.message}. Check your .env file.`);
  process.exit(1);
}

// every active job may be mid-query at once, plus headroom for the failed backstop
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: env.WORKER_CONCURRENCY + 2 });
await pool.query("SELECT 1");

const redis = new Redis(env.REDIS_URL, {
  connectionName: "ai-worker",
  // bullmq requires null: workers block on BZPOPMIN, and the default per-command
  // retry limit would make a redis blip throw instead of reconnecting
  maxRetriesPerRequest: null,
});
await redis.ping();

const checkpointer = await createCheckpointer(pool);

const worker = createResearchWorker({
  db,
  redis,
  checkpointer,
  chatModel,
  embedder,
  settings: env,
});

logWorkerLifecycle(worker, log);

const maintenanceQueue = new Queue(MAINTENANCE_QUEUE, { connection: redis });
const maintenance = new Worker(MAINTENANCE_QUEUE, createMaintenanceProcessor(db, checkpointer), {
  connection: redis,
  concurrency: 1,
  autorun: false,
});
maintenance.on("completed", (job, result) =>
  log.info({ task: job.name, result }, "maintenance done"),
);
maintenance.on("failed", (job, err) => log.error({ task: job?.name, err }, "maintenance failed"));
maintenance.on("error", (err) => log.error({ err }, "maintenance worker error"));
// idempotent: every worker process calls this and there's still one schedule
await scheduleMaintenance(maintenanceQueue, env.MAINTENANCE_EVERY_MS);

// run() resolves only when the worker closes, so don't await it
void worker.run();
void maintenance.run();
log.info(
  {
    queue: RESEARCH_QUEUE,
    pid: process.pid,
    concurrency: env.WORKER_CONCURRENCY,
    rateLimit: `${env.WORKER_RATE_MAX} jobs / ${env.WORKER_RATE_DURATION_MS / 1000}s`,
    cacheTtlHours: env.CACHE_TTL_SECONDS / 3600,
    maintenanceEveryMin: env.MAINTENANCE_EVERY_MS / 60_000,
    llmProvider: env.LLM_PROVIDER,
    llmTimeoutS: env.LLM_TIMEOUT_MS / 1000,
    ...(env.GROQ_BASE_URL && { groqBaseUrl: env.GROQ_BASE_URL }),
    tracing: tracing.enabled ? env.LANGFUSE_BASE_URL : "off (no LANGFUSE_* keys)",
  },
  "ai-worker listening",
);
if (env.GROQ_BASE_URL) {
  log.warn(
    { groqBaseUrl: env.GROQ_BASE_URL },
    "GROQ_BASE_URL is set: LLM calls go there, not Groq",
  );
}

// stop taking jobs, let the active one finish, close connections. if that takes
// too long, exit and let stall detection hand the job to another worker.

const SHUTDOWN_TIMEOUT_MS = 30_000;
let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) {
    log.warn({ signal }, "signal again: exiting now; the active job will be recovered as stalled");
    process.exit(1);
  }
  shuttingDown = true;
  log.info({ signal }, "finishing the active job, taking no new ones (Ctrl+C again to force)");

  const timer = setTimeout(() => {
    log.error({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, "shutdown took too long, exiting anyway");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  timer.unref();

  await worker.close();
  await maintenance.close();
  await maintenanceQueue.close();
  // spans are exported in batches; flush or the last job's trace is lost
  await tracing.shutdown();
  await redis.quit();
  await pool.end();
  clearTimeout(timer);
  log.info("ai-worker stopped cleanly");
}

process.on("SIGINT", (signal) => void shutdown(signal));
process.on("SIGTERM", (signal) => void shutdown(signal));
