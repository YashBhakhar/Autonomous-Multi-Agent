import { JobStatusSchema } from "@repo/shared-types";
import { z } from "zod";
import { JobCursorSchema } from "./job-cursor.js";

// Gateway-only schemas for the shape of HTTP requests. The job body itself
// (JobInputSchema) lives in @repo/shared-types because the web client uses it too.

/** `:id` route param. Rejects "abc" with 400 before it reaches Postgres. */
export const JobIdParamSchema = z.uuid({ error: "id must be a UUID" });

/**
 * `GET /jobs?limit=20&status=failed&q=pgvector&cursor=…` (filters: Phase 9.1).
 * Query-string values are ALWAYS strings ("20"), so `coerce` converts them to
 * a number before the int/min/max checks.
 */
export const ListJobsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  /** Only jobs in this status. An unknown status is a 400, not "no filter". */
  status: JobStatusSchema.optional(),
  /**
   * Case-insensitive "contains" search on the question. Blank (`?q=`, what an
   * empty search box submits) means no filter.
   */
  q: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((q) => q || undefined),
  /** Where the previous page ended (its `nextCursor`). Absent = the newest jobs. */
  cursor: JobCursorSchema.optional(),
});
export type ListJobsQuery = z.infer<typeof ListJobsQuerySchema>;

/**
 * `Last-Event-ID` request header, sent by the browser's EventSource when it
 * reconnects: the id of the last event it received. Missing or garbage means
 * "send everything" (0), not a 400: the header is a resume hint, and a broken
 * one shouldn't stop the client from getting its stream.
 */
export const LastEventIdSchema = z.coerce.number().int().nonnegative().catch(0);
