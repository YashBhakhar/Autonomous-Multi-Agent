/**
 * Phase 8 "Done when": a repeated (8.1) or paraphrased (8.2) question returns
 * immediately, with 0 tokens.
 *
 *   pnpm verify:cache <jobId of the cache-hit submission>
 *
 * The job id is REQUIRED (copy it from the job page URL): a "latest job"
 * fallback would silently check an old job when a submit failed.
 * Reads Postgres and Redis only. Exits 1 if anything is wrong.
 *
 * Checks, for both kinds:
 *  - the job is completed, spent 0 tokens, ran no step, and finished at once;
 *  - its events are exactly cache_hit → completed;
 *  - the source job (cache_hit.sourceJobId) completed with tokens, and its
 *    report is the one this job returned.
 * Exact (8.1): same cache_key; Redis maps it to the source job, with a TTL.
 * Semantic (8.2): similarity ≥ threshold, no guard blocks it (numbers,
 * names), the source's query_cache row is active, and the hit itself wasn't
 * indexed.
 * 8.3: the job row's lookup record (cache_status, the candidate, tokens_saved).
 */
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import {
  SEMANTIC_CACHE_DEFAULT_THRESHOLD,
  exactCacheRedisKey,
  queryNames,
  queryNumbers,
  semanticGuard,
} from "@repo/shared-types";
import { Redis } from "ioredis";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { z } from "zod";

const jobId = process.argv.slice(2).find((a) => a !== "--");
if (!jobId || !/^[0-9a-f-]{36}$/i.test(jobId)) {
  console.error(
    "Usage: pnpm verify:cache <jobId>   (the SECOND submission's id, from the job page URL)",
  );
  process.exit(2);
}

const env = loadEnv(
  coreEnvSchema.extend({
    SEMANTIC_CACHE_THRESHOLD: z.coerce.number().default(SEMANTIC_CACHE_DEFAULT_THRESHOLD),
  }),
);
const client = new pg.Client({ connectionString: env.DATABASE_URL });
await client.connect();
const redis = new Redis(env.REDIS_URL, { lazyConnect: true });
await redis.connect();

let failures = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${msg}`);
};

interface JobRow {
  status: string;
  query: string;
  url: string | null;
  cache_key: string | null;
  result: unknown;
  tokens: number;
  created_at: Date;
  finished_at: Date | null;
  cache_status: string | null;
  cache_candidate_job_id: string | null;
  tokens_saved: number;
}
const loadJob = async (id: string) =>
  (
    await client.query<JobRow>(
      `SELECT status, query, url, cache_key, result, created_at, finished_at,
              prompt_tokens + completion_tokens AS tokens,
              cache_status, cache_candidate_job_id, tokens_saved
       FROM jobs WHERE id = $1`,
      [id],
    )
  ).rows[0];

try {
  const job = await loadJob(jobId);
  if (!job) {
    console.error(`Job ${jobId} not found`);
    process.exit(1);
  }
  console.log(`Job ${jobId}\n  query: ${job.query}${job.url ? `\n  url:   ${job.url}` : ""}`);
  console.log(`  status: ${job.status}, cache_key: ${job.cache_key?.slice(0, 12) ?? "(none)"}…\n`);

  const events = (
    await client.query<{ type: string; payload: Record<string, unknown> }>(
      `SELECT type, payload FROM job_events WHERE job_id = $1 ORDER BY id`,
      [jobId],
    )
  ).rows;
  const hit = events.find((e) => e.type === "cache_hit");

  if (!hit) {
    // The FIRST submission, probably: say what happened to its cache entry.
    const entry = job.cache_key ? await redis.get(exactCacheRedisKey(job.cache_key)) : null;
    console.error(
      `This job was NOT served from the cache: it ran normally (${job.tokens} tokens).\n` +
        (entry === jobId
          ? "Its report IS in the exact cache: submit the same query again and pass the NEW job's id."
          : job.status === "completed"
            ? "Its report is not in the exact cache (see the worker log: 'exact cache: not written (...)')."
            : `It is ${job.status}: wait until it completes, then submit the same query again.`),
    );
    process.exit(1);
  }

  console.log("This job (the cache hit):");
  check(job.status === "completed", "status is completed");
  check(Number(job.tokens) === 0, `0 tokens spent (got ${job.tokens})`);
  const types = events.map((e) => e.type).join(" → ");
  check(types === "cache_hit → completed", `events are cache_hit → completed (got ${types})`);
  const tookMs = job.finished_at ? job.finished_at.getTime() - job.created_at.getTime() : NaN;
  // Both set from Postgres's clock in ONE transaction: 0 ms = no queue, no worker.
  check(tookMs >= 0 && tookMs < 1_000, `finished immediately (${tookMs} ms after it was created)`);

  const kind = String(hit.payload.kind);
  const sourceJobId = String(hit.payload.sourceJobId);
  const source = await loadJob(sourceJobId);
  console.log(`\nThe source job ${sourceJobId} (the one that did the work):`);
  check(source !== undefined, "exists");
  if (source) {
    check(source.status === "completed", "status is completed");
    check(Number(source.tokens) > 0, `spent tokens: ${source.tokens} (= tokens saved by the hit)`);
    if (kind === "exact") {
      check(
        source.cache_key !== null && source.cache_key === job.cache_key,
        "has the same cache_key",
      );
    }
    check(isDeepStrictEqual(source.result, job.result), "its report is the one this job returned");
  }

  // 8.3: the lookup record on the job row (what `pnpm cache:report` reads).
  console.log("\nThe lookup record on this job (8.3):");
  check(
    job.cache_status === `${kind}_hit`,
    `cache_status = ${job.cache_status} (expected ${kind}_hit)`,
  );
  check(job.cache_candidate_job_id === sourceJobId, "cache_candidate_job_id = the source job");
  check(
    source !== undefined && job.tokens_saved === Number(source.tokens) && job.tokens_saved > 0,
    `tokens_saved = ${job.tokens_saved} (= what the source spent)`,
  );

  if (kind === "exact") {
    console.log("\nRedis (exact cache):");
    if (job.cache_key) {
      const key = exactCacheRedisKey(job.cache_key);
      const [value, ttl] = await Promise.all([redis.get(key), redis.ttl(key)]);
      check(value === sourceJobId, `${key.slice(0, 24)}… → ${value ?? "(missing)"}`);
      // -1 = no expiry (a bug: entries must always expire), -2 = key gone.
      check(ttl > 0, `has a TTL: ${ttl > 0 ? `${(ttl / 3600).toFixed(1)} h left` : ttl}`);
    } else {
      check(false, "the job has a cache_key");
    }
  } else {
    const similarity = Number(hit.payload.similarity);
    const matched = String(hit.payload.matchedQuery ?? "");
    console.log(`\nSemantic cache (threshold ${env.SEMANTIC_CACHE_THRESHOLD}):`);
    console.log(`  asked:   ${job.query}\n  matched: ${matched}`);
    check(
      similarity >= env.SEMANTIC_CACHE_THRESHOLD,
      `similarity ${similarity.toFixed(3)} ≥ ${env.SEMANTIC_CACHE_THRESHOLD}`,
    );
    check(
      semanticGuard(job.query, matched) === null,
      `no guard blocks it: same numbers [${queryNumbers(job.query).join(", ")}], ` +
        `same names [${queryNames(job.query).join(", ")}]`,
    );
    const rows = (
      await client.query<{ job_id: string; query_text: string; hours_left: number | null }>(
        `SELECT job_id, query_text,
                extract(epoch FROM expires_at - now()) / 3600 AS hours_left
         FROM query_cache WHERE job_id = ANY($1::uuid[])`,
        [[sourceJobId, jobId]],
      )
    ).rows;
    const sourceRow = rows.find((r) => r.job_id === sourceJobId);
    check(sourceRow?.query_text === matched, "the matched question is the source job's cache row");
    const left = sourceRow?.hours_left === null ? null : Number(sourceRow?.hours_left);
    check(
      left !== null && left > 0,
      `that row is active: ${left !== null && left > 0 ? `${left.toFixed(1)} h left` : "pending or expired"}`,
    );
    // A hit is a copy: indexing it would only add a duplicate of its source.
    check(!rows.some((r) => r.job_id === jobId), "this job (a copy) was not indexed itself");
  }
} finally {
  await client.end();
  redis.disconnect();
}

console.log(failures === 0 ? "\n✅ Cache hit verified" : `\n❌ ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
