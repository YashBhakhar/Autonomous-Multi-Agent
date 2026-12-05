import { createHash } from "node:crypto";
import { SCRIPTED_USAGE, ScriptedChatModel } from "@repo/ai-core/testing";
import { createDb, jobEvents, jobs } from "@repo/db";
import { RESEARCH_QUEUE, ReportSchema, exactCacheRedisKey } from "@repo/shared-types";
import type { JobEvent } from "@repo/shared-types";
import { Queue } from "bullmq";
import { asc, eq } from "drizzle-orm";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { createCheckpointer } from "../../src/checkpointer.js";
import { ingestDocument } from "../../src/ingest/index.js";
import { createResearchWorker } from "../../src/research-worker.js";
import { createFakeEmbedder, readEventStream, startGateway, truncateAll } from "./harness.js";
import type { RunningGateway } from "./harness.js";

/*
 * Phase 10.2: the FULL path, with real infrastructure and a fake LLM.
 *
 *   fetch ──HTTP──► gateway (real process, dist/main.js)
 *                     │ validate, rate-limit, exact cache, INSERT job
 *                     ▼
 *                   BullMQ queue (Redis DB 1)
 *                     ▼
 *                   worker (createResearchWorker: the same wiring as main.ts)
 *                     │ LangGraph: researcher → analyst → critic
 *                     │ ScriptedChatModel instead of Groq, fake embeddings
 *                     ▼
 *                   Postgres (research_engine_test): jobs, job_events, chunks…
 *                     │ + PUBLISH on Redis
 *                     ▼
 *   SSE client ◄──── gateway GET /jobs/:id/stream (replay, then live)
 *
 * Only the two network calls to AI providers are faked. Everything that
 * could break between our own components (HTTP, SQL, queue options, events,
 * pub/sub, SSE framing, the cache) runs for real.
 */

const env = inject("integration");
const embedder = createFakeEmbedder();

let gateway: RunningGateway;
let db: ReturnType<typeof createDb>["db"];
let pool: ReturnType<typeof createDb>["pool"];
let redis: Redis;
let queue: Queue;
let checkpointer: Awaited<ReturnType<typeof createCheckpointer>>;
let worker: ReturnType<typeof createResearchWorker> | undefined;

beforeAll(async () => {
  gateway = await startGateway(env);
  ({ db, pool } = createDb(env.databaseUrl, { maxConnections: 5 }));
  redis = new Redis(env.redisUrl, { maxRetriesPerRequest: null });
  checkpointer = await createCheckpointer(pool);
  queue = new Queue(RESEARCH_QUEUE, { connection: redis }); // to inspect BullMQ's side
});

// A clean slate: no rows, no queue, no cache, no rate-limit counters.
beforeEach(async () => {
  await truncateAll(pool);
  await redis.flushdb(); // DB 1 only: the guard in test-env.ts makes sure it isn't 0
});

afterEach(async (context) => {
  await worker?.close();
  worker = undefined;
  // On a failure, show what the gateway printed: usually the real cause.
  if (context.task.result?.state === "fail") console.log(gateway.output());
});

afterAll(async () => {
  await queue?.close();
  await gateway?.stop();
  // Leave nothing behind: the next run (or a look in pgAdmin) starts empty.
  if (pool) await truncateAll(pool);
  await redis?.flushdb();
  await redis?.quit();
  await pool?.end();
});

// --- Fixtures -------------------------------------------------------------------------

const SOURCE_URL = "https://example.com/rag";
const QUERY = "What is retrieval-augmented generation, and what are its limits?";

/** Two sections → two chunks (a chunk never spans sections): ids 1 and 2. */
async function seedSource(): Promise<void> {
  const text = [
    "## What RAG is",
    "Retrieval-augmented generation retrieves passages from a document store and adds them to the prompt, so the model answers from those passages.",
    "## Limits",
    "Retrieval-augmented generation reduces hallucinations but does not remove them: the model can still misread or ignore the retrieved passages.",
  ].join("\n\n");
  const result = await ingestDocument(db, embedder, {
    url: SOURCE_URL,
    title: "Retrieval-augmented generation",
    byline: null,
    siteName: null,
    text,
    contentHash: createHash("sha256").update(text).digest("hex"),
  });
  expect(result).toMatchObject({ status: "created", chunkCount: 2 });
}

/** The 4 answers a passing run asks for, in the order the agents ask. */
const happyReplies = () =>
  [
    // 1. Researcher: plan (Summary)
    {
      topic: "Retrieval-augmented generation",
      summary: "What RAG is, how it grounds answers, and where it falls short.",
      keyQuestions: ["How does RAG work?", "Does RAG stop hallucinations?", "What are its limits?"],
    },
    // 2. Researcher: notes, citing chunks it was shown
    {
      facts: [
        { claim: "RAG adds retrieved passages to the prompt.", chunkId: 1 },
        { claim: "RAG reduces but does not remove hallucinations.", chunkId: 2 },
      ],
      gaps: [],
    },
    // 3. Analyst: report draft
    {
      summary:
        "RAG retrieves passages and adds them to the prompt, so answers are grounded in them. It reduces hallucinations but does not remove them.",
      keyFindings: [{ text: "Answers are grounded in retrieved passages.", citations: [1] }],
      opportunities: [],
      risks: [{ text: "The model can still misread the passages.", citations: [2] }],
    },
    // 4. Critic: passes it
    { feedback: [], grounded: true, complete: true },
  ].map((reply) => JSON.stringify(reply));

/** Starts a worker that uses `model` for every LLM call. Closed after each test. */
function startWorker(model: ScriptedChatModel): void {
  const created = createResearchWorker({
    db,
    redis,
    checkpointer,
    chatModel: model,
    embedder,
    settings: {
      FAKE_FAILURE_RATE: 0,
      WORKER_CONCURRENCY: 1,
      WORKER_RATE_MAX: 100,
      WORKER_RATE_DURATION_MS: 1_000,
      CACHE_TTL_SECONDS: 3_600,
      LLM_TIMEOUT_MS: 5_000,
    },
  });
  worker = created;
  void created.run();
}

async function postJob(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${gateway.url}/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const streamOf = (jobId: string) => readEventStream(`${gateway.url}/jobs/${jobId}/stream`);

/** The job_events rows, as the stream should have sent them. */
async function storedEvents(jobId: string): Promise<{ id: number; type: string }[]> {
  return db
    .select({ id: jobEvents.id, type: jobEvents.type })
    .from(jobEvents)
    .where(eq(jobEvents.jobId, jobId))
    .orderBy(asc(jobEvents.id));
}

const stepEvents = (events: JobEvent[]) =>
  events.flatMap((e) =>
    e.type === "step_started" || e.type === "step_completed" ? [`${e.step}:${e.type}`] : [],
  );

// --- The tests ------------------------------------------------------------------------

describe("research pipeline, end to end (10.2)", () => {
  it("API → queue → worker → DB → SSE: a job runs the agents and streams every step", async () => {
    await seedSource();
    const model = new ScriptedChatModel({ responses: happyReplies() });
    startWorker(model);

    // API: accepted and queued (not cached).
    const post = await postJob({ query: QUERY });
    expect(post).toEqual({ status: 202, body: { jobId: expect.any(String), cached: false } });
    const jobId = post.body.jobId as string;

    // SSE, opened right away: replay + live, until the server closes it.
    const messages = await streamOf(jobId);
    const events = messages.map((m) => m.event);

    // The agents ran in order, and the stream ended on `completed`.
    expect(stepEvents(events)).toEqual([
      "researcher:step_started",
      "researcher:step_completed",
      "analyst:step_started",
      "analyst:step_completed",
      "critic:step_started",
      "critic:step_completed",
    ]);
    expect(events.at(-1)?.type).toBe("completed");
    expect(events.filter((e) => e.type === "llm_usage")).toHaveLength(4);

    // No gaps, no duplicates: the stream is exactly the stored log.
    const stored = await storedEvents(jobId);
    expect(messages.map((m) => [m.id, m.event.type])).toEqual(stored.map((e) => [e.id, e.type]));

    // The fake LLM got 4 calls, and retrieval reached the prompt: the notes
    // call saw the seeded chunk's text, wrapped as data.
    expect(model.prompts).toHaveLength(4);
    expect(model.prompts[1]).toContain("retrieves passages from a document store");

    // Postgres: the final state of the job.
    const [row] = await db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(row).toMatchObject({
      status: "completed",
      error: null,
      promptTokens: 4 * SCRIPTED_USAGE.inputTokens,
      completionTokens: 4 * SCRIPTED_USAGE.outputTokens,
    });
    expect(row!.startedAt).not.toBeNull();
    expect(row!.finishedAt).not.toBeNull();
    const report = ReportSchema.parse(row!.result);
    expect(report.review?.verdict).toBe("passed");
    // Citations are built in CODE from the evidence: the URL and section are real.
    expect(report.citations).toEqual([
      {
        chunkId: 1,
        url: SOURCE_URL,
        title: "Retrieval-augmented generation",
        section: "What RAG is",
      },
      { chunkId: 2, url: SOURCE_URL, title: "Retrieval-augmented generation", section: "Limits" },
    ]);

    // BullMQ: the queue entry (same id as the row) finished in one attempt.
    // POLLED: the worker commits the `completed` event (which ends the
    // stream) BEFORE the processor returns, and BullMQ marks its entry done
    // only after that. Postgres is the source of truth; BullMQ lags by ms.
    await expect.poll(async () => (await queue.getJob(jobId))?.getState()).toBe("completed");
    expect((await queue.getJob(jobId))?.attemptsMade).toBe(1);

    // The exact cache now points at this job.
    expect(await redis.get(exactCacheRedisKey(row!.cacheKey!))).toBe(jobId);

    // And the REST API agrees.
    const viaApi = (await (await fetch(`${gateway.url}/jobs/${jobId}`)).json()) as {
      status: string;
    };
    expect(viaApi.status).toBe("completed");
  });

  it("the same question again is answered from the exact cache, with no LLM call", async () => {
    await seedSource();
    const model = new ScriptedChatModel({ responses: happyReplies() });
    startWorker(model);
    const first = await postJob({ query: QUERY });
    await streamOf(first.body.jobId as string); // wait for it to finish
    expect(model.prompts).toHaveLength(4);

    // Different case and spacing, no "?": normalises to the same key (8.1).
    const again = await postJob({
      query: "  what is Retrieval-Augmented Generation, and what are its LIMITS ",
    });
    expect(again).toEqual({ status: 200, body: { jobId: expect.any(String), cached: true } });
    const hitId = again.body.jobId as string;
    expect(hitId).not.toBe(first.body.jobId);

    const events = (await streamOf(hitId)).map((m) => m.event);
    expect(events.map((e) => e.type)).toEqual(["cache_hit", "completed"]);
    expect(events[0]).toMatchObject({ kind: "exact", sourceJobId: first.body.jobId });

    expect(model.prompts).toHaveLength(4); // still 4: nothing ran
    const [hit] = await db.select().from(jobs).where(eq(jobs.id, hitId));
    const [source] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.id, first.body.jobId as string));
    expect(hit).toMatchObject({ status: "completed", cacheStatus: "exact_hit", promptTokens: 0 });
    expect(hit!.result).toEqual(source!.result);
    expect(await queue.getJob(hitId)).toBeUndefined(); // never queued
  });

  it("a permanent LLM error fails the job at once: no retries, a `failed` event, no cache", async () => {
    await seedSource();
    const model = new ScriptedChatModel({ responses: happyReplies() });
    // The first call (the plan) gets an HTTP 400, as from a provider.
    model.failures.set(0, Object.assign(new Error("400 invalid request"), { status: 400 }));
    startWorker(model);

    const post = await postJob({ query: QUERY });
    const jobId = post.body.jobId as string;
    const events = (await streamOf(jobId)).map((m) => m.event);

    const last = events.at(-1);
    expect(last?.type).toBe("failed");
    expect(last?.type === "failed" && last.error).toMatch(/^LLM bad_request 400/);
    expect(model.prompts).toHaveLength(1); // stopped at the first call

    const [row] = await db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(row?.status).toBe("failed");
    expect(row?.error).toMatch(/^LLM bad_request 400/);

    await expect.poll(async () => (await queue.getJob(jobId))?.getState()).toBe("failed");
    // 3 attempts allowed, 1 used: a 400 won't fix itself.
    expect((await queue.getJob(jobId))?.attemptsMade).toBe(1);
    expect(await redis.get(exactCacheRedisKey(row!.cacheKey!))).toBeNull();
  });

  it("an invalid request is rejected at the API: nothing stored, nothing queued", async () => {
    const post = await postJob({ query: "hi" }); // under 3 characters
    expect(post.status).toBe(400);

    expect(await db.$count(jobs)).toBe(0);
    const counts = await queue.getJobCounts();
    expect(Object.values(counts).every((n) => n === 0)).toBe(true);
  });
});
