import { normaliseQuery, normaliseUrl } from "@repo/shared-types";
import type { JobInput } from "@repo/shared-types";
import { createHash } from "node:crypto";

/**
 * Bump this to invalidate EVERY exact-cache entry at once, e.g. after a
 * prompt or model change that makes old reports worse than a new run. Old
 * entries are not deleted: nothing asks for their keys any more, and their
 * TTL removes them.
 */
export const EXACT_CACHE_VERSION = 1;

/**
 * The exact-cache key (8.1): sha256 of the version + normalised query +
 * normalised URL (the normalisers live in @repo/shared-types, shared with the
 * semantic cache). Stored in `jobs.cache_key` on EVERY job, and used (via
 * `exactCacheRedisKey`) as the Redis key. Here, not in shared-types, because
 * it needs node:crypto and shared-types also runs in the browser.
 *
 * Why JSON.stringify an array instead of joining strings: with plain
 * concatenation, ("ab", "c") and ("a", "bc") would hash the same. JSON
 * quotes and escapes each part, so the boundaries can't be faked.
 *
 * Why the URL and not the page's CONTENT hash (as the blueprint suggests):
 * the content hash needs the page to be fetched, and only the worker fetches
 * (behind the SSRF guard). 8.3 handles a changed page differently: a job that
 * fetches the URL and sees another content hash EXPIRES the answers built from
 * the old one (the worker's cache-writer.ts), and the gateway checks that.
 *
 * Only the question and URL: `bypassCache` changes how a request is treated,
 * not what it asks, so a refresh writes to the SAME key it skipped.
 */
export function exactCacheKey(input: Pick<JobInput, "query" | "url">): string {
  const parts = [
    `research-v${EXACT_CACHE_VERSION}`,
    normaliseQuery(input.query),
    input.url ? normaliseUrl(input.url) : null,
  ];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
