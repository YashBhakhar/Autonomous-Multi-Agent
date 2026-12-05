import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { queryCache } from "@repo/db";
import type { Database } from "@repo/db";
import type { Job, Queue } from "bullmq";
import { and, isNull, lt, sql } from "drizzle-orm";

/*
 * HOUSEKEEPING (Phase 8.2), as a BullMQ JOB SCHEDULER on its own queue.
 *
 * A job scheduler (BullMQ ≥ 5.16; it replaces the older "repeatable jobs")
 * is a recipe stored in Redis: "every N ms, add this job". Whichever worker
 * is running picks each one up, so:
 *  - no cron daemon and no setInterval: a setInterval would run in EVERY
 *    worker process (3 workers = 3 sweeps), and stop when that process dies;
 *  - `upsertJobScheduler(id, ...)` is idempotent: every worker calls it at
 *    startup, and there is still ONE schedule (keyed by the id). Changing the
 *    interval and restarting updates it in place;
 *  - each run is an ordinary job: retried on failure, its return value kept,
 *    and visible in Bull Board (the "maintenance" queue).
 */

export const SWEEP_JOB = "sweep";
export const SWEEP_SCHEDULER_ID = "cache-and-checkpoint-sweep";

/** A pending semantic-cache row older than this belongs to a job that never got cached. */
const PENDING_MAX_AGE = "1 day";
/** Failed jobs keep their LangGraph checkpoints this long, for a manual retry (7.6). */
const FAILED_CHECKPOINT_RETENTION = "7 days";
/** At most this many checkpoint threads per run: a big backlog drains over several runs. */
const CHECKPOINT_BATCH = 100;

/** What one sweep did. Returned by the job, so Bull Board shows it. */
export interface SweepResult {
  /** Semantic-cache rows past their expiry. */
  expiredCacheRows: number;
  /** Pending rows whose job never activated them (failed, unverified, demo). */
  abandonedCacheRows: number;
  /** LangGraph threads deleted (or found, in a dry run). */
  checkpointThreads: number;
}

/**
 * Deletes semantic-cache rows that can never be served again. (The EXACT
 * cache needs no sweep: Redis deletes expired keys by itself.)
 */
export async function sweepQueryCache(db: Database) {
  const expired = await db
    .delete(queryCache)
    .where(lt(queryCache.expiresAt, sql`now()`))
    .returning({ id: queryCache.id });
  const abandoned = await db
    .delete(queryCache)
    .where(
      and(
        isNull(queryCache.expiresAt),
        lt(queryCache.createdAt, sql`now() - ${PENDING_MAX_AGE}::interval`),
      ),
    )
    .returning({ id: queryCache.id });
  return { expiredCacheRows: expired.length, abandonedCacheRows: abandoned.length };
}

/**
 * The 7.6 carry-over: LangGraph's tables (schema `langgraph`) have no foreign
 * key to `jobs`, so nothing deletes a thread's saved states except us. A
 * thread is stale when its job:
 *  - no longer exists (deleted), or
 *  - completed (the processor deletes it after the commit; a crash in
 *    between leaves it behind), or
 *  - failed more than 7 days ago (kept until then for a manual retry).
 * Queued and running jobs are never touched: their state is how they resume.
 */
export async function findStaleCheckpointThreads(db: Database): Promise<string[]> {
  const rows = await db.execute<{ thread_id: string }>(sql`
    SELECT DISTINCT c.thread_id
    FROM langgraph.checkpoints c
    LEFT JOIN jobs j ON j.id::text = c.thread_id
    WHERE j.id IS NULL
       OR j.status = 'completed'
       OR (j.status = 'failed' AND j.finished_at < now() - ${FAILED_CHECKPOINT_RETENTION}::interval)
    LIMIT ${CHECKPOINT_BATCH}`);
  return rows.rows.map((r) => r.thread_id);
}

/** Deletes stale threads through LangGraph's own API (its tables are its business). */
export async function sweepCheckpoints(
  db: Database,
  checkpointer: BaseCheckpointSaver,
  { dryRun = false } = {},
): Promise<number> {
  const threads = await findStaleCheckpointThreads(db);
  if (!dryRun) for (const id of threads) await checkpointer.deleteThread(id);
  return threads.length;
}

/** The maintenance queue's processor. One job name for now: the sweep. */
export function createMaintenanceProcessor(db: Database, checkpointer: BaseCheckpointSaver) {
  return async (job: Job): Promise<SweepResult> => {
    if (job.name !== SWEEP_JOB) throw new Error(`Unknown maintenance job "${job.name}"`);
    const cache = await sweepQueryCache(db);
    const checkpointThreads = await sweepCheckpoints(db, checkpointer);
    return { ...cache, checkpointThreads };
  };
}

/**
 * Creates or updates the schedule. Safe to call from every worker at every
 * start (upsert by id). `every` counts from when the schedule was created,
 * and the first sweep is added right away, so a restart doesn't wait an hour.
 */
export async function scheduleMaintenance(queue: Queue, everyMs: number): Promise<void> {
  await queue.upsertJobScheduler(
    SWEEP_SCHEDULER_ID,
    { every: everyMs },
    {
      name: SWEEP_JOB,
      data: {},
      // Keep a day of history in Redis (24 hourly runs), not every run forever.
      opts: { removeOnComplete: 24, removeOnFail: 50, attempts: 3 },
    },
  );
}
