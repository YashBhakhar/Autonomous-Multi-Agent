import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { queryCache } from "@repo/db";
import type { Database } from "@repo/db";
import type { Job, Queue } from "bullmq";
import { and, isNull, lt, sql } from "drizzle-orm";

// a bullmq job scheduler rather than setInterval, which would run in every worker
// process. upsert by id is idempotent: every worker calls it, there's still one schedule.

export const SWEEP_JOB = "sweep";
export const SWEEP_SCHEDULER_ID = "cache-and-checkpoint-sweep";

// pending rows older than this belong to jobs that never got cached
const PENDING_MAX_AGE = "1 day";
// failed jobs keep their checkpoints this long for a manual retry
const FAILED_CHECKPOINT_RETENTION = "7 days";
const CHECKPOINT_BATCH = 100;

export interface SweepResult {
  expiredCacheRows: number;
  abandonedCacheRows: number;
  checkpointThreads: number;
}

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

// langgraph's tables have no fk to jobs, so nothing else deletes stale threads.
// queued and running jobs are never touched: their checkpoints are how they resume.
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

export async function sweepCheckpoints(
  db: Database,
  checkpointer: BaseCheckpointSaver,
  { dryRun = false } = {},
): Promise<number> {
  const threads = await findStaleCheckpointThreads(db);
  if (!dryRun) for (const id of threads) await checkpointer.deleteThread(id);
  return threads.length;
}

export function createMaintenanceProcessor(db: Database, checkpointer: BaseCheckpointSaver) {
  return async (job: Job): Promise<SweepResult> => {
    if (job.name !== SWEEP_JOB) throw new Error(`Unknown maintenance job "${job.name}"`);
    const cache = await sweepQueryCache(db);
    const checkpointThreads = await sweepCheckpoints(db, checkpointer);
    return { ...cache, checkpointThreads };
  };
}

// the first sweep is added right away, so a restart doesn't wait a full interval
export async function scheduleMaintenance(queue: Queue, everyMs: number): Promise<void> {
  await queue.upsertJobScheduler(
    SWEEP_SCHEDULER_ID,
    { every: everyMs },
    {
      name: SWEEP_JOB,
      data: {},
      opts: { removeOnComplete: 24, removeOnFail: 50, attempts: 3 },
    },
  );
}
