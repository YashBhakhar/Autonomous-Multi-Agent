import type { JobEvent } from "@repo/shared-types";
import { JobEventSchema } from "@repo/shared-types";
import type { JobEventRow, NewJobEventRow } from "./schema/index.js";

/**
 * JobEvent → job_events row. The common fields get their own columns
 * (job_id, type, created_at); everything specific to the event type
 * (step, durationMs, error, ...) goes into the jsonb `payload`.
 */
export function toJobEventRow(event: JobEvent): NewJobEventRow {
  const { jobId, type, at, ...payload } = event;
  return { jobId, type, createdAt: new Date(at), payload };
}

/**
 * job_events row → JobEvent. Parsed with the shared schema, so a row written
 * by an older worker (or edited by hand) fails loudly instead of reaching the
 * browser in the wrong shape.
 */
export function toJobEvent(row: JobEventRow): JobEvent {
  return JobEventSchema.parse({
    ...row.payload,
    jobId: row.jobId,
    type: row.type,
    at: row.createdAt.toISOString(),
  });
}
