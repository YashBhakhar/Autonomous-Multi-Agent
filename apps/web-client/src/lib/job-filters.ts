import { JobStatusSchema } from "@repo/shared-types";
import type { JobListFilters } from "./api";

export type SearchParams = Record<string, string | string[] | undefined>;

// must match the gateway's limit, a longer q is a 400
export const MAX_SEARCH_LENGTH = 200;

// unknown values are dropped rather than sent on as a 400; the cursor is opaque so it passes through
export function parseJobFilters(params: SearchParams): JobListFilters {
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

export function jobsHref(filters: JobListFilters): string {
  const params = new URLSearchParams();
  if (filters.status) params.set("status", filters.status);
  if (filters.q) params.set("q", filters.q);
  if (filters.cursor) params.set("cursor", filters.cursor);
  const query = params.toString();
  return query ? `/jobs?${query}` : "/jobs";
}
