import { z } from "zod";

export const JobInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(3, "Query must be at least 3 characters")
    .max(500, "Query must be at most 500 characters"),
  // private/loopback addresses are blocked later by the SSRF guard
  url: z.url({ protocol: /^https?$/, error: "URL must be a valid http(s) URL" }).optional(),
  // skips cache reads only; the fresh report still replaces the cached answer
  bypassCache: z.boolean().default(false),
});
export type JobInput = z.infer<typeof JobInputSchema>;

// 202 when queued, 200 with cached: true when answered from the cache
export interface CreateJobResponse {
  jobId: string;
  cached: boolean;
}

export const JobStatusSchema = z.enum(["queued", "running", "completed", "failed"]);
export type JobStatus = z.infer<typeof JobStatusSchema>;
