import type { Report } from "./report.js";

// WHATWG URL is a global in Node and in browsers, but this package compiles
// against plain ES2023 (no DOM, no @types/node), on purpose, so code for
// only one runtime can't slip in. Declare just the part we use.
declare const URL: new (url: string) => { hash: string; readonly href: string };

// The result caches (Phase 8): rules shared by the gateway (reads), the
// worker (writes) and the scripts (probe, backfill), so they can't drift apart.
// Everything here is pure (no Node APIs): the web client imports this package.

/**
 * Default minimum cosine similarity for a SEMANTIC hit, chosen from DATA in
 * 8.3 (`pnpm eval:cache`: 46 labelled pairs, gemini-embedding-001,
 * RETRIEVAL_QUERY, both guards applied):
 *   0.92 (the 8.2 start):  9/20 paraphrases hit, 0 false hits
 *   0.90:                 13/20 paraphrases hit, 0 false hits ← chosen
 *   0.89:                 14/20, 0 false hits, but only 0.007 above the
 *                         closest DIFFERENT pair (a narrower-scope question, 0.883)
 * Rule: the lowest threshold with 0 false hits AND a margin ≥ 0.01. Without
 * the names guard, "Google Docs vs Sheets" / "... vs Slides" (0.926) was a
 * false hit even at 0.92. Re-run the eval after adding labelled pairs.
 */
export const SEMANTIC_CACHE_DEFAULT_THRESHOLD = 0.9;

/**
 * What the cache did for one submission (jobs.cache_status, Phase 8.3):
 *  - exact_hit / semantic_hit: answered from the cache, nothing ran;
 *  - miss: looked, found nothing usable, the job runs;
 *  - bypassed: the user asked for a fresh run ("skip the cache");
 *  - skipped: not looked up semantically (a demo run, or the semantic
 *    cache is off / failed), after an exact miss.
 */
export const CACHE_STATUSES = ["exact_hit", "semantic_hit", "miss", "bypassed", "skipped"] as const;
export type CacheStatus = (typeof CACHE_STATUSES)[number];

/** Default lifetime of both cache entries (CACHE_TTL_SECONDS): 24 h. */
export const CACHE_DEFAULT_TTL_SECONDS = 86_400;

/**
 * Redis key of one EXACT-cache entry (8.1). The VALUE is the id of the job
 * that did the work (its report lives in Postgres, `jobs.result`); the key
 * has a TTL, set by the worker when it writes the entry.
 *
 * `cacheKey` is the sha256 the gateway computed from the normalised input
 * and stored in `jobs.cache_key` (see the gateway's cache-key.ts).
 */
export function exactCacheRedisKey(cacheKey: string): string {
  return `cache:exact:${cacheKey}`;
}

/**
 * The query as the exact cache compares it. Two queries that normalise to the
 * same string get the same answer, so this is deliberately CONSERVATIVE: it
 * only removes differences that can't change what the user asked.
 *  - NFKC: Unicode look-alikes become one form ("ﬁ" → "fi", full-width → ASCII).
 *  - lower case: "What is RAG" = "what is rag".
 *  - whitespace runs → one space, trimmed.
 *  - trailing ? ! . removed: "what is rag?" = "what is rag".
 * It does NOT drop stop words or reorder words: "rag vs fine-tuning" and
 * "fine-tuning vs rag" may deserve different reports. Matching paraphrases is
 * the semantic cache's job (8.2).
 */
export function normaliseQuery(query: string): string {
  return query
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s?!.]+$/u, "");
}

/**
 * The URL as both caches compare it. WHATWG `URL` already lower-cases the
 * scheme and host, drops a default port and adds the "/" path. We also drop
 * the #fragment: the server never sees it, so the page is the same.
 * The query string is kept as-is (`?page=2` is a different page; sorting the
 * parameters could change meaning on some sites).
 */
export function normaliseUrl(url: string): string {
  const parsed = new URL(url);
  parsed.hash = "";
  return parsed.href;
}

/**
 * The numbers in a query (years, quarters, versions, amounts), as a sorted
 * set: "Acme pricing Q3 2025" → ["2025", "3"].
 */
export function queryNumbers(query: string): string[] {
  const found = query.normalize("NFKC").match(/\d+(?:[.,]\d+)*/g) ?? [];
  return [...new Set(found)].sort();
}

/**
 * The SEMANTIC cache's number guard (8.2). Measured with gemini-embedding-001:
 * "Acme pricing Q3 2025" vs "... Q4 2025" scores 0.982, HIGHER than every real
 * paraphrase we tried (0.905–0.965). A digit barely moves an embedding, but it
 * changes the answer. So a semantic hit also needs the SAME numbers in both
 * queries. "Q3" vs "third quarter" then misses: a false miss only costs a
 * run, a false hit serves the wrong report.
 */
export function sameNumbers(a: string, b: string): boolean {
  const x = queryNumbers(a);
  const y = queryNumbers(b);
  return x.length === y.length && x.every((n, i) => n === y[i]);
}

/** Words, split on anything that isn't a letter or digit: "GPT-4o's" → ["GPT", "4o", "s"]. */
const words = (text: string) =>
  text
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/**
 * The NAMES in a query: words that look like a proper noun, which is where
 * "which thing?" lives. A word counts when it has:
 *  - two or more capitals, or a capital after the first letter: acronyms and
 *    brands (RAG, UK, PostgreSQL, iPhone, PayPal), anywhere in the question;
 *  - a leading capital and is NOT the first word (the first word is usually
 *    just capitalised: "What", "Explain"): Sheets, Haiku, Apollo.
 * Heuristic, and blind to lower-case typing ("notion pricing").
 */
export function queryNames(query: string): string[] {
  return words(query).filter(
    (w, i) => /\p{Lu}.*\p{Lu}/u.test(w) || /^.+\p{Lu}/u.test(w) || (i > 0 && /^\p{Lu}/u.test(w)),
  );
}

/**
 * The SEMANTIC cache's names guard (8.3). Measured: "Google Docs vs Google
 * Sheets for project tracking" vs "... Google Slides ..." = 0.926, higher
 * than 13 of 20 real paraphrases. One word changes the product, and the
 * embedding barely notices. So every name in one question must appear
 * (case-insensitively, anywhere) in the other: "Explain Kubernetes" matches
 * "kubernetes explained". An acronym vs its expansion ("RAG" vs
 * "retrieval-augmented generation") then misses: like the number guard, it
 * can only turn a hit into a miss, never the reverse.
 */
export function sameNames(a: string, b: string): boolean {
  const inA = new Set(words(a).map((w) => w.toLowerCase()));
  const inB = new Set(words(b).map((w) => w.toLowerCase()));
  return (
    queryNames(a).every((n) => inB.has(n.toLowerCase())) &&
    queryNames(b).every((n) => inA.has(n.toLowerCase()))
  );
}

/**
 * Which guard blocks a semantic hit between two questions, or null if none
 * does. Both are deterministic checks for what embeddings are bad at: a
 * changed number or a changed name barely moves the vector.
 */
export function semanticGuard(a: string, b: string): "numbers" | "names" | null {
  if (!sameNumbers(a, b)) return "numbers";
  if (!sameNames(a, b)) return "names";
  return null;
}

/** A demo marker such as [demo:weak-draft] (7.4): the run is meant to be watched. */
export function hasDemoMarker(query: string): boolean {
  return /\[demo:[\w-]+\]/i.test(query);
}

/**
 * Why a finished report must NOT be served to later requests, or null if it
 * may. A cached answer is repeated to everyone who asks the same (or a
 * similar) thing for the whole TTL, so only cache what we would be happy to
 * repeat:
 *  - unverified: the Critic loop gave up (7.4). Caching it would hand the
 *    same doubtful report to every later asker, with no chance of a better run.
 *  - no findings: "the sources had nothing on this" can change soon (a page
 *    gets ingested, a search setting improves). Caching NEGATIVE results is
 *    a separate decision, usually with a much shorter TTL.
 *  - demo: a [demo:weak-draft] run exists to be watched, not to be skipped.
 */
export function cacheSkipReason(report: Report, query: string): string | null {
  if (hasDemoMarker(query)) return "a [demo:…] run";
  if (report.review?.verdict !== "passed") return "the Critic did not pass the report";
  if (report.keyFindings.length === 0) return "the report has no findings";
  return null;
}
