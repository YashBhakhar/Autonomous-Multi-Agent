import { jobLogFields, logger } from "@repo/ai-core";
import { jobEvents, toJobEventRow } from "@repo/db";
import type { Database } from "@repo/db";
import { jobEventsChannel } from "@repo/shared-types";
import type { JobEvent, JobEventMessage } from "@repo/shared-types";
import type { Redis } from "ioredis";

export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

// insert into job_events is the source of truth; the publish is best effort.
// `alongside` runs in the same transaction. a duplicate event inserts nothing and
// resolves false, but `alongside` still runs, so it must be safe to repeat.
export type EmitJobEvent = (
  event: JobEvent,
  alongside?: (tx: Transaction) => Promise<unknown>,
) => Promise<boolean>;

export function createEventEmitter(db: Database, redis: Redis): EmitJobEvent {
  return async (event, alongside) => {
    const id = await db.transaction(async (tx) => {
      await alongside?.(tx);
      // no conflict target, so DO NOTHING covers every unique index, partial ones included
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
      await redis.publish(jobEventsChannel(event.jobId), JSON.stringify(message));
    } catch (err) {
      // already committed: a client that missed it gets it from the replay on reconnect
      logger().error(
        { err, ...jobLogFields(event.jobId), eventId: id },
        "publish failed (the event is still in job_events)",
      );
    }
    return true;
  };
}
