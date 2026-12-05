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

// --- Logging (Phase 11.3): structured JSON (pretty in development) -----------
// Lines written while a job runs carry its jobId and traceId (processor.ts).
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

// --- Tracing (Phase 5.3): FIRST, so every span created later is exported ----

// Off (no-op) unless LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY are set.
const tracing = initTracing(env);

// --- LLM (fail fast if the selected provider's key is missing) --------------

// One model instance, shared by all jobs (it holds no per-request state).
// No in-process retries (getChatModel's default maxRetries: 0): a failed call
// fails the ATTEMPT, and BullMQ retries it with the provider-aware backoff
// below (Phase 5.5). One retry layer, visible in Bull Board and Langfuse.
let chatModel: ReturnType<typeof getChatModel>;
// Embeddings (Phase 7.2): the Researcher embeds the job's page and its queries.
let embedder: ReturnType<typeof createEmbedder>;
try {
  chatModel = getChatModel({}, env);
  embedder = createEmbedder({ env });
} catch (err) {
  if (!(err instanceof ProviderConfigError)) throw err;
  log.fatal(`${err.message}. Check your .env file.`);
  process.exit(1);
}

// --- Connections (fail fast if WSL Postgres/Redis aren't running) ----------

// Pool sized from concurrency: every active job may be mid-query at once, plus
// headroom for the `failed` backstop and the occasional extra query. A pool
// smaller than concurrency makes jobs queue up for a connection: a hidden
// bottleneck that looks like "the worker is slow".
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: env.WORKER_CONCURRENCY + 2 });
await pool.query("SELECT 1");

const redis = new Redis(env.REDIS_URL, {
  connectionName: "ai-worker",
  // REQUIRED for workers. A worker waits for jobs with a BLOCKING command
  // (BZPOPMIN) that can legitimately take a long time. With ioredis's default
  // (20 retries per command), a Redis blip would make it throw instead of
  // reconnecting and carrying on. BullMQ refuses a non-null value here.
  maxRetriesPerRequest: null,
});
await redis.ping();

// Phase 7.6: LangGraph saves each job's graph state here after every node, so
// a crashed job resumes from its last finished node. Creates the `langgraph`
// schema and tables on first start.
const checkpointer = await createCheckpointer(pool);

// --- The worker -------------------------------------------------------------

// The wiring (processor, agents, cache writer, limiter, backoff, failure
// backstop) lives in research-worker.ts, shared with the integration tests
// (10.2). This file only supplies the real parts and owns the process.
const worker = createResearchWorker({
  db,
  redis,
  checkpointer,
  chatModel,
  embedder,
  settings: env,
});

// active / completed / failed attempt / stalled / error, with jobId + traceId.
logWorkerLifecycle(worker, log);

// --- Housekeeping (Phase 8.2) -------------------------------------------------

// Its own queue and worker, so a sweep never waits behind a 2-minute research
// job (or holds one up). Concurrency 1: two sweeps at once gain nothing.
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
// Idempotent: every worker process runs this at start, and there is still ONE schedule.
await scheduleMaintenance(maintenanceQueue, env.MAINTENANCE_EVERY_MS);

// run() resolves only when the worker closes, so don't await it here.
// Errors inside the run loop are reported through the 'error' listener above.
void worker.run();
void maintenance.run();
// The pid lets you hard-kill this exact process when testing crash recovery.
// One line, with the settings as FIELDS: a log tool can show "which worker
// ran with which limits" without parsing a sentence. No secrets in here.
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

// --- Graceful shutdown -------------------------------------------------------
//
// SIGINT = Ctrl+C. SIGTERM = what Docker/Kubernetes/systemd send before a stop.
// (On Windows only Ctrl+C really arrives; Stop-Process is a hard kill, like SIGKILL.)
//
// Graceful = stop taking new jobs, let the ACTIVE job finish, close connections.
// If we can't finish within SHUTDOWN_TIMEOUT_MS (an orchestrator will send
// SIGKILL soon anyway), exit, and leave the job to stall detection: its lock
// expires, another worker re-runs it, and the idempotent processor resumes
// from its checkpoints.

const SHUTDOWN_TIMEOUT_MS = 30_000;
let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) {
    // A second Ctrl+C means "now". Safe for the same reason as the timeout.
    log.warn({ signal }, "signal again: exiting now; the active job will be recovered as stalled");
    process.exit(1);
  }
  shuttingDown = true;
  log.info({ signal }, "finishing the active job, taking no new ones (Ctrl+C again to force)");

  const timer = setTimeout(() => {
    log.error({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, "shutdown took too long, exiting anyway");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  timer.unref(); // don't keep the process alive just for this timer

  await worker.close(); // stops fetching, waits for the running processor to return
  await maintenance.close();
  // The SCHEDULE stays in Redis (that's the point): the next worker to start
  // picks it up. Closing the Queue only releases this process's handle.
  await maintenanceQueue.close();
  // Spans are sent in BATCHES in the background: flush the last ones, or the
  // final job's trace is lost. (A hard kill loses them anyway.)
  await tracing.shutdown();
  await redis.quit();
  await pool.end();
  clearTimeout(timer);
  log.info("ai-worker stopped cleanly");
}

process.on("SIGINT", (signal) => void shutdown(signal));
process.on("SIGTERM", (signal) => void shutdown(signal));
