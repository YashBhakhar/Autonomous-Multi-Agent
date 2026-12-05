import type { Report } from "./report.js";

// no DOM/node types here (the web client imports this), so declare the URL bits we use
declare const URL: new (url: string) => { hash: string; readonly href: string };

// tuned on the labelled eval set: lowest value with no false hits and a >= 0.01 margin
export const SEMANTIC_CACHE_DEFAULT_THRESHOLD = 0.9;

// skipped = no semantic lookup (demo run, or semantic cache off/failed) after an exact miss
export const CACHE_STATUSES = ["exact_hit", "semantic_hit", "miss", "bypassed", "skipped"] as const;
export type CacheStatus = (typeof CACHE_STATUSES)[number];

export const CACHE_DEFAULT_TTL_SECONDS = 86_400;

// value is the id of the job that did the work; the report itself lives in Postgres
export function exactCacheRedisKey(cacheKey: string): string {
  return `cache:exact:${cacheKey}`;
}

// deliberately conservative: no stop-word removal or reordering ("rag vs x" != "x vs rag")
export function normaliseQuery(query: string): string {
  return query
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s?!.]+$/u, "");
}

// the fragment never reaches the server; the query string is kept as-is
export function normaliseUrl(url: string): string {
  const parsed = new URL(url);
  parsed.hash = "";
  return parsed.href;
}

export function queryNumbers(query: string): string[] {
  const found = query.normalize("NFKC").match(/\d+(?:[.,]\d+)*/g) ?? [];
  return [...new Set(found)].sort();
}

// a digit barely moves an embedding but changes the answer (Q3 vs Q4 scored 0.98)
export function sameNumbers(a: string, b: string): boolean {
  const x = queryNumbers(a);
  const y = queryNumbers(b);
  return x.length === y.length && x.every((n, i) => n === y[i]);
}

// "GPT-4o's" -> ["GPT", "4o", "s"]
const words = (text: string) =>
  text
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

// proper-noun heuristic: a capital after the first letter, or a capitalised non-first word
export function queryNames(query: string): string[] {
  return words(query).filter(
    (w, i) => /\p{Lu}.*\p{Lu}/u.test(w) || /^.+\p{Lu}/u.test(w) || (i > 0 && /^\p{Lu}/u.test(w)),
  );
}

// a swapped product name barely moves the embedding, so names must match both ways
export function sameNames(a: string, b: string): boolean {
  const inA = new Set(words(a).map((w) => w.toLowerCase()));
  const inB = new Set(words(b).map((w) => w.toLowerCase()));
  return (
    queryNames(a).every((n) => inB.has(n.toLowerCase())) &&
    queryNames(b).every((n) => inA.has(n.toLowerCase()))
  );
}

export function semanticGuard(a: string, b: string): "numbers" | "names" | null {
  if (!sameNumbers(a, b)) return "numbers";
  if (!sameNames(a, b)) return "names";
  return null;
}

export function hasDemoMarker(query: string): boolean {
  return /\[demo:[\w-]+\]/i.test(query);
}

// only cache reports we'd be happy to repeat to everyone for the whole TTL
export function cacheSkipReason(report: Report, query: string): string | null {
  if (hasDemoMarker(query)) return "a [demo:…] run";
  if (report.review?.verdict !== "passed") return "the Critic did not pass the report";
  if (report.keyFindings.length === 0) return "the report has no findings";
  return null;
}
