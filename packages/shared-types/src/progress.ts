import { z } from "zod";
import { JobEventSchema } from "./events.js";

/**
 * Redis pub/sub channel for one job's live progress events.
 * The worker PUBLISHes here; the gateway SUBSCRIBEs while an SSE client is open.
 */
export function jobEventsChannel(jobId: string): string {
  return `job:${jobId}:events`;
}

/**
 * What travels on the channel: the event plus its `job_events.id`.
 *
 * The id is what makes replay + live work together: the gateway sends it as
 * the SSE `id:` field, skips anything it has already sent (id <= last sent),
 * and a reconnecting browser sends it back as `Last-Event-ID`.
 */
export const JobEventMessageSchema = z.object({
  id: z.number().int().positive(),
  event: JobEventSchema,
});
export type JobEventMessage = z.infer<typeof JobEventMessageSchema>;
