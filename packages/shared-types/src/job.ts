import { z } from "zod";

/** Body of `POST /jobs`. Validated in the gateway before anything is stored. */
export const JobInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(3, "Query must be at least 3 characters")
    .max(500, "Query must be at most 500 characters"),
  // Only http(s). Private/loopback addresses are blocked later by the SSRF guard (Phase 6.1).
  url: z.url({ protocol: /^https?$/, error: "URL must be a valid http(s) URL" }).optional(),
  // Phase 8.3: "skip the cache". Neither cache is READ, so the job runs; its
  // fresh report is still WRITTEN, and replaces the older answer to the same
  // question (a refresh, like HTTP's Cache-Control: no-cache).
  bypassCache: z.boolean().default(false),
});
export type JobInput = z.infer<typeof JobInputSchema>;

/**
 * Response of `POST /jobs` (Phase 8.1).
 *  - cache miss: 202 Accepted, `cached: false`, the job is queued.
 *  - cache hit:  200 OK, `cached: true`, the job is ALREADY completed with a
 *    copy of an earlier identical job's report (0 tokens).
 */
export interface CreateJobResponse {
  jobId: string;
  cached: boolean;
}

/** Lifecycle of a job: queued -> running -> completed | failed. */
export const JobStatusSchema = z.enum(["queued", "running", "completed", "failed"]);
export type JobStatus = z.infer<typeof JobStatusSchema>;
