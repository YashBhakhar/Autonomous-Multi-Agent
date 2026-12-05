import { jobLogFields, logger } from "@repo/ai-core";
import { jobEvents, toJobEventRow } from "@repo/db";
import type { Database } from "@repo/db";
import { jobEventsChannel } from "@repo/shared-types";
import type { JobEvent, JobEventMessage } from "@repo/shared-types";
import type { Redis } from "ioredis";

/** The `tx` Drizzle hands to a `db.transaction(async (tx) => ...)` callback. */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Records one progress event, then announces it:
 *   1. INSERT into job_events (durable, replayable)  ← source of truth
 *   2. PUBLISH on job:{id}:events (live, fire-and-forget)
 *
 * `alongside` runs in the SAME transaction as the insert. Use it for a status
 * change that belongs with the event (e.g. status=completed + "completed"
 * event), so a reader never sees one without the other.
 *
 * IDEMPOTENT (Phase 4.2): if the event already exists (a second
 * `step_completed` for the same step, or a second terminal event; see the
 * unique indexes on job_events), nothing is inserted or published and it
 * resolves `false`. `alongside` still runs, so it must be safe to repeat
 * (guard its UPDATE with a WHERE on the current status).
 */
export type EmitJobEvent = (
  event: JobEvent,
  alongside?: (tx: Transaction) => Promise<unknown>,
) => Promise<boolean>;

export function createEventEmitter(db: Database, redis: Redis): EmitJobEvent {
  return async (event, alongside) => {
    const id = await db.transaction(async (tx) => {
      await alongside?.(tx);
      // No conflict target: DO NOTHING covers every unique index, partial ones
      // included. On a conflict, RETURNING gives no row.
      const [row] = await tx
        .insert(jobEvents)
        .values(toJobEventRow(event))
        .onConflictDoNothing()
        .returning({ id: jobEvents.id });
      return row?.id;
    });

    if (id === undefined) {
      logger().info(
        { ...jobLogFields(event.jobId), event: event.type },
        "event already recorded, skipped (duplicate)",
      );
      return false;
    }

    const message: JobEventMessage = { id, event };
    try {
      // PUBLISH returns how many subscribers received it: 0 if no browser is
      // watching, which is fine. Pub/sub keeps nothing for later.
      await redis.publish(jobEventsChannel(event.jobId), JSON.stringify(message));
    } catch (err) {
      // The event is already committed, so a client that missed it gets it
      // from the replay when it (re)connects. Don't fail the job over it.
      logger().error(
        { err, ...jobLogFields(event.jobId), eventId: id },
        "publish failed (the event is still in job_events)",
      );
    }
    return true;
  };
}
