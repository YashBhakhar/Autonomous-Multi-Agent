import { JobStatusSchema } from "@repo/shared-types";
import { z } from "zod";
import { JobCursorSchema } from "./job-cursor.js";

export const JobIdParamSchema = z.uuid({ error: "id must be a UUID" });

export const ListJobsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: JobStatusSchema.optional(),
  // blank search box (`?q=`) means no filter
  q: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((q) => q || undefined),
  cursor: JobCursorSchema.optional(),
});
export type ListJobsQuery = z.infer<typeof ListJobsQuerySchema>;

// it's only a resume hint, so garbage replays everything instead of a 400
export const LastEventIdSchema = z.coerce.number().int().nonnegative().catch(0);
