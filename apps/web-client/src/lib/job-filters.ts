import { JobStatusSchema } from "@repo/shared-types";
import type { JobListFilters } from "./api";

/** What Next passes a page as `searchParams` (after awaiting it). */
export type SearchParams = Record<string, string | string[] | undefined>;

/** The search box's limit, the same as the gateway's (a longer q is a 400). */
export const MAX_SEARCH_LENGTH = 200;

/**
 * The URL's query string → filters for `GET /jobs` (9.1).
 *
 * The URL is user input: anyone can type `/jobs?status=paused`. Instead of
 * forwarding that to the gateway (a 400, then an error page), a value we
 * don't understand is DROPPED, and the page shows all jobs. Only the cursor
 * is passed through as-is: it's opaque, so only the gateway can judge it.
 */
export function parseJobFilters(params: SearchParams): JobListFilters {
  // `?status=a&status=b` arrives as an array: use the first.
  const one = (key: string) => {
    const value = params[key];
    return Array.isArray(value) ? value[0] : value;
  };
  const status = JobStatusSchema.safeParse(one("status"));
  const q = one("q")?.trim().slice(0, MAX_SEARCH_LENGTH);
  return {
    status: status.success ? status.data : undefined,
    q: q || undefined,
    cursor: one("cursor") || undefined,
  };
}

/**
 * Filters → a `/jobs` link. The URL holds ALL the list's state, so a filtered
 * view can be bookmarked, shared, reloaded, and the Back button works.
 */
export function jobsHref(filters: JobListFilters): string {
  const params = new URLSearchParams();
  if (filters.status) params.set("status", filters.status);
  if (filters.q) params.set("q", filters.q);
  if (filters.cursor) params.set("cursor", filters.cursor);
  const query = params.toString();
  return query ? `/jobs?${query}` : "/jobs";
}
