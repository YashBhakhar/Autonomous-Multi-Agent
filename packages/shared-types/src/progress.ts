import { z } from "zod";
import { JobEventSchema } from "./events.js";

export function jobEventsChannel(jobId: string): string {
  return `job:${jobId}:events`;
}

// the id doubles as the SSE id: reconnects resume via Last-Event-ID and repeats are skipped
export const JobEventMessageSchema = z.object({
  id: z.number().int().positive(),
  event: JobEventSchema,
});
export type JobEventMessage = z.infer<typeof JobEventMessageSchema>;
