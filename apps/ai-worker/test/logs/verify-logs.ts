/**
 * Phase 11.3 "Done when": structured logs with jobId and traceId.
 *
 *   pnpm verify:logs
 *
 * One job, end to end, with BOTH services logging JSON:
 *   - the BUILT gateway (child process, LOG_FORMAT=json, LOG_LEVEL=debug);
 *   - the production worker wiring in this process, its log lines captured;
 *   - the fake Groq API (no quota), the test database and Redis DB 1 (wiped
 *     before and after, the same guards as the integration tests).
 * Then it checks every line and prints a few. Exits 1 if a check fails.
 */
import { fileURLToPath } from "node:url";
import { getAiEnv, getChatModel, initLogging, jobTraceId } from "@repo/ai-core";
import { startFakeLlmServer } from "@repo/ai-core/testing";
import { createDb, migrateDatabase } from "@repo/db";
import { Redis } from "ioredis";
import { createCheckpointer } from "../../src/checkpointer.js";
import { createResearchWorker } from "../../src/research-worker.js";
import { logWorkerLifecycle } from "../../src/worker-logs.js";
import { createDatabaseIfMissing } from "../integration/global-setup.js";
import type { RunningGateway } from "../integration/harness.js";
import {
  createFakeEmbedder,
  readEventStream,
  startGateway,
  truncateAll,
} from "../integration/harness.js";
import { integrationEnvFrom } from "../integration/test-env.js";

type Line = Record<string, unknown> & { msg?: string; time?: string };

try {
  process.loadEnvFile(fileURLToPath(new URL("../../../../.env", import.meta.url)));
} catch {
  // no .env: the URLs come from the environment
}
const env = integrationEnvFrom(process.env);

// The worker's lines go into this array (and nowhere else).
const workerLines: Line[] = [];
const workerLog = initLogging({
  service: "ai-worker",
  level: "debug",
  destination: { write: (line: string) => workerLines.push(JSON.parse(line) as Line) },
});

await createDatabaseIfMissing(env.databaseUrl);
await migrateDatabase(env.databaseUrl);
const { db, pool } = createDb(env.databaseUrl, { maxConnections: 4 });
const redis = new Redis(env.redisUrl, {
  maxRetriesPerRequest: null,
  connectionName: "verify-logs",
});
const checkpointer = await createCheckpointer(pool);
await truncateAll(pool);
await redis.flushdb();
const fake = await startFakeLlmServer({ log: false });

const FAKE_KEY = "gsk_FAKE_KEY_MUST_NOT_BE_LOGGED";
const worker = createResearchWorker({
  db,
  redis,
  checkpointer,
  chatModel: getChatModel(
    {},
    getAiEnv({ LLM_PROVIDER: "groq", GROQ_API_KEY: FAKE_KEY, GROQ_BASE_URL: fake.url }),
  ),
  embedder: createFakeEmbedder(),
  settings: {
    FAKE_FAILURE_RATE: 0,
    WORKER_CONCURRENCY: 1,
    WORKER_RATE_MAX: 10,
    WORKER_RATE_DURATION_MS: 1000,
    CACHE_TTL_SECONDS: 3600,
    LLM_TIMEOUT_MS: 30_000,
  },
});
logWorkerLifecycle(worker, workerLog); // the same lifecycle lines as main.ts
void worker.run();

const checks: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

let gateway: RunningGateway | undefined;
let jobId = "";
let gatewayLines: Line[];
const REQUEST_ID = "verify-logs-req-1";
try {
  gateway = await startGateway({
    ...env,
    extra: { LOG_FORMAT: "json", LOG_LEVEL: "debug" },
  });
  const startupLines = gateway.output().split("\n").filter(Boolean).length;

  // One job: POST (with our own request id), the SSE stream to the end, GET.
  const res = await fetch(`${gateway.url}/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-request-id": REQUEST_ID },
    body: JSON.stringify({
      query: `Verify logs ${Date.now()}: what is retrieval-augmented generation?`,
    }),
  });
  const body = (await res.json()) as { jobId: string };
  jobId = body.jobId;
  console.log(
    `POST /jobs → ${res.status} ${JSON.stringify(body)} (x-request-id: ${res.headers.get("x-request-id")})`,
  );
  const events = await readEventStream(`${gateway.url}/jobs/${jobId}/stream`);
  await fetch(`${gateway.url}/jobs/${jobId}`);
  console.log(`stream: ${events.map((e) => e.event.type).join(" → ")}\n`);
  await new Promise((r) => setTimeout(r, 300)); // the last request line is written on finish

  // --- Parse ---
  const raw = gateway.output().split("\n").filter(Boolean);
  const unparsable = raw.filter((l) => {
    try {
      JSON.parse(l);
      return false;
    } catch {
      return true;
    }
  });
  gatewayLines = raw.slice(startupLines).flatMap((l) => {
    try {
      return [JSON.parse(l) as Line];
    } catch {
      return [];
    }
  });
  const traceId = jobTraceId(jobId);
  const all = [...gatewayLines, ...workerLines];

  // --- Checks ---
  check(
    "every line is JSON with level, time, service and msg",
    unparsable.length === 0 &&
      all.every((l) => l.level && typeof l.time === "string" && l.service && l.msg !== undefined),
    `${raw.length} gateway + ${workerLines.length} worker lines` +
      (unparsable.length ? `; not JSON: ${unparsable[0]!.slice(0, 80)}` : ""),
  );
  const workerMissing = workerLines.filter((l) => l.jobId !== jobId || l.traceId !== traceId);
  check(
    "worker: EVERY line has the job's jobId and traceId",
    workerLines.length > 0 && workerMissing.length === 0,
    workerMissing.length
      ? `${workerMissing.length} without: ${JSON.stringify(workerMissing[0])}`
      : `${workerLines.length} lines: ${[...new Set(workerLines.map((l) => l.msg))].join(" | ")}`,
  );
  const reqOf = (l: Line) => (l.req ?? {}) as { id?: string; method?: string; url?: string };
  const requestLines = gatewayLines.filter(
    (l) => l.res !== undefined && l.responseTime !== undefined,
  );
  // About THIS job: the POST that created it, and every URL with its id. (The
  // harness's readiness probe, GET /jobs, is about no job: no jobId, correctly.)
  const aboutJob = requestLines.filter(
    (l) =>
      (reqOf(l).method === "POST" && reqOf(l).url === "/jobs") ||
      String(reqOf(l).url).includes(jobId),
  );
  const requestMissing = aboutJob.filter((l) => l.jobId !== jobId || l.traceId !== traceId);
  check(
    "gateway: every request line about the job has its jobId and traceId",
    aboutJob.length === 3 && requestMissing.length === 0,
    `${aboutJob.length} request lines (${aboutJob.map((l) => `${reqOf(l).method} ${reqOf(l).url}`).join(", ")})` +
      (requestMissing.length ? `; missing on ${JSON.stringify(requestMissing[0]?.req)}` : ""),
  );
  // Inside those requests, lines logged BEFORE the job existed (the cache
  // lookup) can't know the jobId: they share the request id with ones that do.
  const jobRequestIds = new Set(aboutJob.map((l) => reqOf(l).id));
  const inJobRequests = gatewayLines.filter((l) => jobRequestIds.has(reqOf(l).id));
  const early = inJobRequests.filter((l) => l.jobId === undefined);
  check(
    "gateway: lines without a jobId are tied to the job by their request id",
    early.every((l) => jobRequestIds.has(reqOf(l).id)) && inJobRequests.length > aboutJob.length,
    `${inJobRequests.length} lines in the job's requests; ${early.length} written before the job existed: ` +
      (early.map((l) => `"${l.msg}"`).join(", ") || "none"),
  );
  const postLines = gatewayLines.filter((l) => reqOf(l).id === REQUEST_ID);
  check(
    "gateway: the caller's X-Request-Id is used and returned",
    res.headers.get("x-request-id") === REQUEST_ID && postLines.length > 0,
    `${postLines.length} line(s) with req.id "${REQUEST_ID}"`,
  );
  check(
    "traceId is the job's Langfuse trace id (the UUID without dashes)",
    traceId === jobId.replaceAll("-", ""),
    traceId,
  );
  const text = JSON.stringify(all) + raw.join("\n");
  check(
    "no secret and no question text in any line",
    !text.includes(FAKE_KEY) && !text.includes("Verify logs"),
    "API key and query absent",
  );

  // --- Show a few lines ---
  const sample = (lines: Line[], pick: (l: Line) => boolean) => {
    const line = lines.find(pick);
    if (line) console.log(JSON.stringify(line));
  };
  console.log("Sample lines (one job, both services):");
  sample(gatewayLines, (l) => l.msg === "job created and queued");
  sample(requestLines, (l) => (l.req as { method: string }).method === "POST");
  sample(workerLines, (l) => l.msg === "job active");
  sample(workerLines, (l) => String(l.msg).startsWith("step: analyst"));
  sample(workerLines, (l) => l.msg === "review finished");
  sample(workerLines, (l) => l.msg === "job completed");
} catch (err) {
  check("the run itself", false, (err as Error).message);
  if (gateway) console.error(`\n--- gateway output ---\n${gateway.output()}`);
} finally {
  await worker.close();
  await gateway?.stop();
  await fake.close();
  await truncateAll(pool);
  await redis.flushdb();
  await redis.quit();
  await pool.end();
}

console.log("\nChecks:");
for (const c of checks) console.log(`  ${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`);
if (checks.some((c) => !c.ok)) {
  console.log("\n❌ verify:logs failed");
  process.exitCode = 1;
} else {
  console.log(`\n✅ verify:logs passed (job ${jobId}; test data cleaned up)`);
}
