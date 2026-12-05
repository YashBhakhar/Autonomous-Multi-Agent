/**
 * Phase 8.3 "Done when": the LOGS show the similarity distribution.
 *
 *   pnpm cache:report [--days 7]
 *
 * Reads the lookup record the gateway stores on every job (jobs.cache_*,
 * tokens_saved). Postgres only, no API call. Shows:
 *  - what the cache did (hit rate, tokens saved vs spent);
 *  - what the lookups cost in time (the exact path vs the embedding path);
 *  - the similarity distribution of semantic lookups (hits, misses, and
 *    misses a guard blocked);
 *  - NEAR-MISSES with both questions: label each one (should it have hit?)
 *    and add it to scripts/lib/cache-eval-pairs.ts, then `pnpm eval:cache`
 *    re-checks the threshold on the bigger set. That loop is how the
 *    threshold keeps following real traffic.
 */
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import { parseArgs } from "node:util";
import pg from "pg";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: { days: { type: "string", default: "7" } },
});
const days = Number(values.days);
const env = loadEnv(coreEnvSchema);
const client = new pg.Client({ connectionString: env.DATABASE_URL });
await client.connect();

interface Row {
  id: string;
  query: string;
  status: string;
  similarity: number | null;
  threshold: number | null;
  blocked_by: string | null;
  candidate_query: string | null;
  lookup_ms: number | null;
  tokens_saved: number;
  tokens_spent: number;
}

try {
  const { rows } = await client.query<Row>(
    `SELECT j.id, j.query, j.cache_status AS status, j.cache_similarity AS similarity,
            j.cache_threshold AS threshold, j.cache_blocked_by AS blocked_by,
            c.query AS candidate_query, j.cache_lookup_ms AS lookup_ms, j.tokens_saved,
            j.prompt_tokens + j.completion_tokens AS tokens_spent
     FROM jobs j LEFT JOIN jobs c ON c.id = j.cache_candidate_job_id
     WHERE j.cache_status IS NOT NULL AND j.created_at > now() - make_interval(days => $1)
     ORDER BY j.created_at`,
    [days],
  );
  console.log(`Cache lookups in the last ${days} day(s): ${rows.length}\n`);
  if (rows.length === 0) {
    console.log(
      "Nothing yet: submit some questions (jobs created before 8.3 have no lookup record).",
    );
    process.exit(0);
  }

  // --- What the cache did ------------------------------------------------------
  const by = (s: string) => rows.filter((r) => r.status === s);
  const exact = by("exact_hit");
  const semantic = by("semantic_hit");
  const misses = by("miss");
  const read = rows.filter((r) => r.status !== "bypassed"); // lookups that READ the cache
  const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}%` : "-");
  const sum = (xs: Row[], f: (r: Row) => number) => xs.reduce((s, r) => s + f(r), 0);
  console.log("Outcome          jobs");
  for (const s of ["exact_hit", "semantic_hit", "miss", "skipped", "bypassed"]) {
    console.log(`  ${s.padEnd(14)} ${String(by(s).length).padStart(4)}`);
  }
  const hits = exact.length + semantic.length;
  console.log(
    `\nHit rate: ${pct(hits, read.length)} (${hits} of ${read.length} lookups; bypassed runs excluded)` +
      `\nTokens saved by hits: ${sum([...exact, ...semantic], (r) => r.tokens_saved).toLocaleString("en-US")}` +
      `   spent by runs: ${sum(rows, (r) => Number(r.tokens_spent)).toLocaleString("en-US")}`,
  );

  // --- What the lookups cost ------------------------------------------------------
  const percentile = (xs: number[], p: number) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : undefined;
  };
  const timing = (label: string, xs: Row[]) => {
    const ms = xs.map((r) => r.lookup_ms).filter((m): m is number => m !== null);
    if (ms.length) {
      console.log(
        `  ${label.padEnd(40)} p50 ${percentile(ms, 50)} ms   p95 ${percentile(ms, 95)} ms   (n=${ms.length})`,
      );
    }
  };
  console.log("\nLookup time (added to POST /jobs):");
  timing("exact hit (Redis + 1 SELECT)", exact);
  timing("semantic path (embedding + pgvector)", [...semantic, ...misses]);
  // Is the embedding worth it? Every exact miss pays for one.
  const embedded = semantic.length + misses.length;
  if (embedded > 0) {
    console.log(
      `  → ${embedded} embedding call(s) bought ${semantic.length} semantic hit(s) ` +
        `(${pct(semantic.length, embedded)}), saving ${sum(semantic, (r) => r.tokens_saved).toLocaleString("en-US")} tokens`,
    );
  }

  // --- The similarity distribution ----------------------------------------------
  const scored = rows.filter((r) => r.similarity !== null);
  console.log(
    `\nSimilarity of the closest earlier question (${scored.length} semantic lookups)` +
      `\n  # semantic hit   . miss (below threshold)   x miss (a guard blocked it)`,
  );
  // 0.02-wide bins, indexed by integers (adding 0.02 in a float loop drifts),
  // from 1.00 down to the lowest score seen. The latest threshold's bin is
  // always shown, even when empty, so you can see what sits just below it.
  const binOf = (v: number) => Math.min(49, Math.floor(v * 50 + 1e-9));
  const threshold = scored.at(-1)?.threshold ?? null;
  const lowest = Math.min(...scored.map((r) => binOf(r.similarity!)));
  for (let bin = 49; bin >= Math.max(0, lowest); bin--) {
    const inBin = scored.filter((r) => binOf(r.similarity!) === bin);
    const isThreshold = threshold !== null && binOf(threshold) === bin;
    if (inBin.length === 0 && !isThreshold) continue;
    const marks = inBin
      .map((r) => (r.status === "semantic_hit" ? "#" : r.blocked_by ? "x" : "."))
      .sort()
      .join("");
    console.log(
      `  ${(bin / 50).toFixed(2)}–${((bin + 1) / 50).toFixed(2)}  ${marks}` +
        (isThreshold ? `  ← threshold ${threshold}` : ""),
    );
  }

  // --- Near-misses: the pairs worth labelling -------------------------------------
  const near = misses
    .filter(
      (r) =>
        r.similarity !== null &&
        r.threshold !== null &&
        (r.blocked_by || r.similarity >= r.threshold - 0.06),
    )
    .sort((a, b) => b.similarity! - a.similarity!);
  console.log(
    `\nNear-misses (${near.length}): label each one. Should it have hit? Add it to scripts/lib/cache-eval-pairs.ts`,
  );
  for (const r of near) {
    console.log(
      `  ${r.similarity!.toFixed(3)}${r.blocked_by ? ` [${r.blocked_by} differ]` : ""}  "${r.query}"\n         vs "${r.candidate_query ?? "(job deleted)"}"`,
    );
  }
} finally {
  await client.end();
}
