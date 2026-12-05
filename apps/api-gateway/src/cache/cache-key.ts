import { normaliseQuery, normaliseUrl } from "@repo/shared-types";
import type { JobInput } from "@repo/shared-types";
import { createHash } from "node:crypto";

// bump to invalidate all exact-cache entries; old keys just expire via TTL
export const EXACT_CACHE_VERSION = 1;

// bypassCache is deliberately not part of the key, so a refresh overwrites the entry it skipped.
// keyed on the url, not page content: only the worker fetches, and it expires stale answers itself.
export function exactCacheKey(input: Pick<JobInput, "query" | "url">): string {
  // JSON array, not concatenation, so ("ab","c") and ("a","bc") can't collide
  const parts = [
    `research-v${EXACT_CACHE_VERSION}`,
    normaliseQuery(input.query),
    input.url ? normaliseUrl(input.url) : null,
  ];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
