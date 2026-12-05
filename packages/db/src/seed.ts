/**
 * Sample data for UI work: `pnpm db:seed`.
 *
 * Idempotent: every job has a FIXED uuid. Jobs are inserted with
 * ON CONFLICT DO NOTHING, and events are inserted only for the jobs that were
 * actually new. Run it once or ten times, the result is the same.
 */
import { DatabaseUrlSchema, loadEnv } from "@repo/config/env";
import { z } from "zod";

import { createDb } from "./client.js";
import { jobEvents, jobs, type NewJob, type NewJobEventRow } from "./schema/index.js";

try {
  process.loadEnvFile("../../.env"); // cwd is packages/db when run via pnpm
} catch {
  // no .env file: rely on real environment variables
}
const env = loadEnv(z.object({ DATABASE_URL: DatabaseUrlSchema }));

// Timestamps relative to "now" so the job list looks fresh.
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

type SeedEvent = Pick<NewJobEventRow, "type" | "payload"> & { at: Date };
type SeedJob = NewJob & { id: string; events: SeedEvent[] };

/** One job per status, so every UI state (badge, spinner, error) has data. */
const seedJobs: SeedJob[] = [
  {
    id: "00000000-0000-4000-8000-000000000001",
    query: "What are the main risks of adopting serverless for a fintech startup?",
    status: "completed",
    cacheKey: "seed-completed",
    // The Phase 7.3 Report shape. (Already-seeded databases keep the old
    // { summary } row: the seed never overwrites, and the job page labels it.)
    result: {
      summary:
        "Cold starts, vendor lock-in and compliance auditing are the main risks of serverless for a fintech startup.",
      keyFindings: [
        { text: "Cold starts add latency to rarely used functions.", citations: [1] },
        { text: "Each provider's services tie the code to that provider.", citations: [2] },
      ],
      opportunities: [{ text: "Paying per request keeps early costs low.", citations: [1] }],
      risks: [{ text: "Audit trails are harder to prove for regulators.", citations: [2] }],
      citations: [
        {
          chunkId: 1,
          url: "https://example.com/serverless",
          title: "Serverless",
          section: "Performance",
        },
        {
          chunkId: 2,
          url: "https://example.com/serverless",
          title: "Serverless",
          section: "Risks",
        },
      ],
    },
    promptTokens: 1840,
    completionTokens: 620,
    createdAt: minutesAgo(60),
    startedAt: minutesAgo(59),
    finishedAt: minutesAgo(57),
    events: [
      { type: "step_started", payload: { step: "researcher" }, at: minutesAgo(59) },
      {
        type: "step_completed",
        payload: { step: "researcher", durationMs: 45_000 },
        at: minutesAgo(58),
      },
      { type: "step_started", payload: { step: "analyst" }, at: minutesAgo(58) },
      {
        type: "step_completed",
        payload: { step: "analyst", durationMs: 60_000 },
        at: minutesAgo(57),
      },
      { type: "completed", payload: {}, at: minutesAgo(57) },
    ],
  },
  {
    id: "00000000-0000-4000-8000-000000000002",
    query: "Summarise the competitive landscape for AI code review tools",
    url: "https://example.com/ai-code-review-market",
    status: "running",
    cacheKey: "seed-running",
    promptTokens: 950,
    createdAt: minutesAgo(5),
    startedAt: minutesAgo(4),
    events: [
      { type: "step_started", payload: { step: "researcher" }, at: minutesAgo(4) },
      {
        type: "step_completed",
        payload: { step: "researcher", durationMs: 50_000 },
        at: minutesAgo(3),
      },
      { type: "step_started", payload: { step: "analyst" }, at: minutesAgo(3) },
    ],
  },
  {
    id: "00000000-0000-4000-8000-000000000003",
    query: "Extract pricing tiers from this page",
    url: "https://example.invalid/pricing",
    status: "failed",
    cacheKey: "seed-failed",
    error: "Fetch failed: getaddrinfo ENOTFOUND example.invalid",
    createdAt: minutesAgo(30),
    startedAt: minutesAgo(29),
    finishedAt: minutesAgo(29),
    events: [
      { type: "step_started", payload: { step: "researcher" }, at: minutesAgo(29) },
      {
        type: "failed",
        payload: { error: "Fetch failed: getaddrinfo ENOTFOUND example.invalid" },
        at: minutesAgo(29),
      },
    ],
  },
  {
    id: "00000000-0000-4000-8000-000000000004",
    query: "Compare Postgres full-text search with Elasticsearch for a small SaaS",
    status: "queued",
    cacheKey: "seed-queued",
    createdAt: minutesAgo(1),
    events: [], // nothing has happened yet
  },
];

async function main() {
  const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 1 });

  try {
    // One transaction: either all seed data lands, or none of it does.
    const { insertedJobs, insertedEvents } = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(jobs)
        .values(seedJobs.map(({ events: _events, ...job }) => job))
        .onConflictDoNothing({ target: jobs.id }) // already seeded -> skip
        .returning({ id: jobs.id });

      // Only jobs that were new in THIS run get events. Without this check a
      // second run would append duplicate events (job_events ids are generated).
      const newIds = new Set(inserted.map((r) => r.id));
      const events = seedJobs
        .filter((job) => newIds.has(job.id))
        .flatMap((job) =>
          job.events.map(({ at, ...e }) => ({ ...e, jobId: job.id, createdAt: at })),
        );

      if (events.length > 0) await tx.insert(jobEvents).values(events);
      return { insertedJobs: inserted.length, insertedEvents: events.length };
    });

    const skipped = seedJobs.length - insertedJobs;
    console.log(
      `🌱 Seed done: ${insertedJobs} jobs and ${insertedEvents} events inserted, ${skipped} jobs already existed.`,
    );
  } finally {
    await pool.end(); // otherwise the open pool keeps Node running
  }
}

main().catch((err: unknown) => {
  console.error("❌ Seed failed:", err);
  process.exit(1);
});
