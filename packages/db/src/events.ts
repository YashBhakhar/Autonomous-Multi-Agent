import type { JobEvent } from "@repo/shared-types";
import { JobEventSchema } from "@repo/shared-types";
import type { JobEventRow, NewJobEventRow } from "./schema/index.js";

export function toJobEventRow(event: JobEvent): NewJobEventRow {
  const { jobId, type, at, ...payload } = event;
  return { jobId, type, createdAt: new Date(at), payload };
}

// parsed so a stale or hand-edited row fails loudly instead of reaching the browser
export function toJobEvent(row: JobEventRow): JobEvent {
  return JobEventSchema.parse({
    ...row.payload,
    jobId: row.jobId,
    type: row.type,
    at: row.createdAt.toISOString(),
  });
}
