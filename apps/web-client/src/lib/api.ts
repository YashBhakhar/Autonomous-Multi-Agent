import { JobSourcesResponseSchema, StatsSchema } from "@repo/shared-types";
import type {
  CacheStatus,
  CitedPassage,
  CreateJobResponse,
  JobInput,
  JobStatus,
  Stats,
} from "@repo/shared-types";

// NEXT_PUBLIC_ so it's inlined for the browser too (EventSource)
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

export const jobStreamUrl = (id: string) => `${API_URL}/jobs/${id}/stream`;

export interface JobSummaryView {
  id: string;
  query: string;
  url: string | null;
  status: JobStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  promptTokens: number;
  completionTokens: number;
  /** null for jobs that predate the cache */
  cacheStatus: CacheStatus | null;
  tokensSaved: number;
}

export interface JobListPage {
  jobs: JobSummaryView[];
  nextCursor: string | null;
}

export interface JobListFilters {
  status?: JobStatus;
  q?: string;
  cursor?: string;
}

export interface JobView extends JobSummaryView {
  error: string | null;
  cacheSimilarity?: number | null;
  cacheThreshold?: number | null;
  cacheBlockedBy?: "numbers" | "names" | null;
  cacheLookupMs?: number | null;
  /** unknown: older jobs stored a different shape, validated where it's rendered */
  result?: unknown;
}

export class RateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`Rate limited, retry after ${retryAfterSeconds}s`);
    this.name = "RateLimitedError";
  }
}

// 202 = queued, 200 = served from the cache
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

export async function getJob(id: string): Promise<JobView | null> {
  const res = await fetch(`${API_URL}/jobs/${id}`);
  if (res.status === 404 || res.status === 400) return null; // 400 = not a UUID
  if (!res.ok) throw new Error(`GET /jobs/${id} failed: ${res.status}`);
  return res.json();
}

export async function getJobSources(id: string): Promise<Map<number, CitedPassage>> {
  const res = await fetch(`${API_URL}/jobs/${id}/sources`);
  if (!res.ok) throw new Error(`GET /jobs/${id}/sources failed: ${res.status}`);
  const { passages } = JobSourcesResponseSchema.parse(await res.json());
  return new Map(passages.map((p) => [p.chunkId, p]));
}

// 400 from GET /jobs, in practice a truncated or edited cursor
export class InvalidListQueryError extends Error {
  constructor(detail: string) {
    super(`GET /jobs rejected the query: ${detail}`);
    this.name = "InvalidListQueryError";
  }
}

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

export async function getStats(days: number | null): Promise<Stats> {
  const res = await fetch(`${API_URL}/stats${days === null ? "" : `?days=${days}`}`);
  if (!res.ok) throw new Error(`GET /stats failed: ${res.status}`);
  return StatsSchema.parse(await res.json());
}
