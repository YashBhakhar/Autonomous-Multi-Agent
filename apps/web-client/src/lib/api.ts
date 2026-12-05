import { JobSourcesResponseSchema, StatsSchema } from "@repo/shared-types";
import type {
  CacheStatus,
  CitedPassage,
  CreateJobResponse,
  JobInput,
  JobStatus,
  Stats,
} from "@repo/shared-types";

/**
 * Where the api-gateway lives. NEXT_PUBLIC_* variables are inlined into the
 * browser bundle at build time, so the same value works on the server
 * (Server Components, Server Actions) and in the browser (EventSource).
 */
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

/** Browser URL of a job's SSE stream. */
export const jobStreamUrl = (id: string) => `${API_URL}/jobs/${id}/stream`;

/**
 * One row of `GET /jobs` (dates arrive as ISO strings). The gateway leaves
 * out the report and the error: a page of 20 reports would be large.
 */
export interface JobSummaryView {
  id: string;
  query: string;
  url: string | null;
  status: JobStatus;
  createdAt: string;
  /** When a worker first picked it up. Null while queued. */
  startedAt: string | null;
  /** completed or failed. Null until then. */
  finishedAt: string | null;
  /** LLM tokens so far: the worker adds to these after every call (5.4). */
  promptTokens: number;
  completionTokens: number;
  /** Phase 8.3: what the cache did for this submission (null before 8.3). */
  cacheStatus: CacheStatus | null;
  tokensSaved: number;
}

/** One page of the job list (9.1). Pass `nextCursor` back to get the next one. */
export interface JobListPage {
  jobs: JobSummaryView[];
  nextCursor: string | null;
}

/** What `/jobs` can be filtered by. Every field is optional: none = all jobs. */
export interface JobListFilters {
  status?: JobStatus;
  q?: string;
  cursor?: string;
}

/** The full job from `GET /jobs/:id`. */
export interface JobView extends JobSummaryView {
  /** Set when status = failed. */
  error: string | null;
  cacheSimilarity?: number | null;
  cacheThreshold?: number | null;
  cacheBlockedBy?: "numbers" | "names" | null;
  /** Time spent in the cache lookups (exact + semantic), embedding included. */
  cacheLookupMs?: number | null;
  /**
   * The report (jobs.result), null until completed. Typed `unknown`: it's
   * validated with ReportSchema where it's shown, and jobs from before 7.3
   * stored an older shape.
   */
  result?: unknown;
}

// --- Server-side calls (Server Components and Server Actions) ---------------

/** The gateway answered 429: too many jobs from this caller recently. */
export class RateLimitedError extends Error {
  constructor(
    /** Seconds until a retry can succeed, from the Retry-After header. */
    readonly retryAfterSeconds: number,
  ) {
    super(`Rate limited, retry after ${retryAfterSeconds}s`);
    this.name = "RateLimitedError";
  }
}

/** 202 = queued, 200 = answered from the cache (Phase 8.1). Both are `ok`. */
export async function createJob(input: JobInput): Promise<CreateJobResponse> {
  const res = await fetch(`${API_URL}/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (res.status === 429) {
    throw new RateLimitedError(Number(res.headers.get("retry-after")) || 60);
  }
  if (!res.ok) throw new Error(`POST /jobs failed: ${res.status} ${await res.text()}`);
  return res.json();
}

/** The job, or null on 404. */
export async function getJob(id: string): Promise<JobView | null> {
  const res = await fetch(`${API_URL}/jobs/${id}`);
  if (res.status === 404 || res.status === 400) return null; // 400 = not a UUID
  if (!res.ok) throw new Error(`GET /jobs/${id} failed: ${res.status}`);
  return res.json();
}

/**
 * The text of each passage the job's report cites (9.3), by chunk id. Empty
 * until the job has a report. Validated: the page renders it.
 */
export async function getJobSources(id: string): Promise<Map<number, CitedPassage>> {
  const res = await fetch(`${API_URL}/jobs/${id}/sources`);
  if (!res.ok) throw new Error(`GET /jobs/${id}/sources failed: ${res.status}`);
  const { passages } = JobSourcesResponseSchema.parse(await res.json());
  return new Map(passages.map((p) => [p.chunkId, p]));
}

/** The gateway rejected the list query (400): in practice, a cursor edited or cut short. */
export class InvalidListQueryError extends Error {
  constructor(detail: string) {
    super(`GET /jobs rejected the query: ${detail}`);
    this.name = "InvalidListQueryError";
  }
}

/** Newest first, filtered, one page at a time (9.1). */
export async function listJobs(filters: JobListFilters = {}, limit = 20): Promise<JobListPage> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (filters.status) params.set("status", filters.status);
  if (filters.q) params.set("q", filters.q);
  if (filters.cursor) params.set("cursor", filters.cursor);
  const res = await fetch(`${API_URL}/jobs?${params}`);
  if (res.status === 400) throw new InvalidListQueryError(await res.text());
  if (!res.ok) throw new Error(`GET /jobs failed: ${res.status}`);
  return res.json();
}

/** The stats page's numbers (9.4) for jobs submitted in the last `days` days (null = all time). */
export async function getStats(days: number | null): Promise<Stats> {
  const res = await fetch(`${API_URL}/stats${days === null ? "" : `?days=${days}`}`);
  if (!res.ok) throw new Error(`GET /stats failed: ${res.status}`);
  return StatsSchema.parse(await res.json());
}
