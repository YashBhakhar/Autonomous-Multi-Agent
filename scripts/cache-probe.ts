/**
 * Phase 8.2: what WOULD the semantic cache do with this question? A dry
 * lookup: it creates no job, queues nothing and calls no chat model.
 *
 *   pnpm cache:probe "<question>" [--url <url>] [--expect hit|miss]
 *
 * One embedding call (Gemini), then the same SQL (findSimilarQueries),
 * threshold and guards (numbers, names) as the gateway. Prints the 5 nearest active
 * entries with their similarity, so you can SEE why it hits or misses.
 * With --expect, exits 1 if the verdict differs (for "Done when" checks).
 *
 * Differences from a real submission: the exact cache (checked first by the
 * gateway) is not consulted, and the matched job's report isn't re-validated.
 */
import { aiEnvShape, createEmbedder } from "@repo/ai-core";
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import { createDb, findSimilarQueries } from "@repo/db";
import {
  SEMANTIC_CACHE_DEFAULT_THRESHOLD,
  normaliseUrl,
  queryNames,
  queryNumbers,
  semanticGuard,
} from "@repo/shared-types";
import { parseArgs } from "node:util";
import { z } from "zod";

const { values, positionals } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: { url: { type: "string" }, expect: { type: "string" } },
  allowPositionals: true,
});
const query = positionals.join(" ").trim();
if (query.length < 3 || (values.expect && !["hit", "miss"].includes(values.expect))) {
  console.error('Usage: pnpm cache:probe "<question>" [--url <url>] [--expect hit|miss]');
  process.exit(2);
}

const env = loadEnv(
  coreEnvSchema.extend({
    ...aiEnvShape,
    SEMANTIC_CACHE_THRESHOLD: z.coerce.number().default(SEMANTIC_CACHE_DEFAULT_THRESHOLD),
  }),
);
const threshold = env.SEMANTIC_CACHE_THRESHOLD;
const urlKey = values.url ? normaliseUrl(values.url) : null;
const embedder = createEmbedder({ env });
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 1 });

try {
  const t0 = performance.now();
  const embedding = await embedder.embedQuery(query);
  const embedMs = performance.now() - t0;
  const candidates = await findSimilarQueries(db, { embedding, model: embedder.model, urlKey });

  console.log(`Question: ${query}`);
  console.log(
    `Numbers:  [${queryNumbers(query).join(", ")}]   Names: [${queryNames(query).join(", ")}]`,
  );
  console.log(`URL:      ${urlKey ?? "(none)"}`);
  console.log(`Embedded with ${embedder.model} in ${embedMs.toFixed(0)} ms (1 API call)\n`);

  let verdict: { hit: boolean; why: string } | undefined;
  if (candidates.length === 0) {
    console.log("No active entries for this model and URL.");
  } else {
    console.log(`Nearest active entries (threshold ${threshold}):`);
    for (const c of candidates) {
      const above = c.similarity >= threshold;
      const blocked = semanticGuard(query, c.queryText);
      const outcome = !above ? "below" : blocked ? `${blocked} differ` : "HIT";
      console.log(
        `  ${c.similarity.toFixed(3)}  ${outcome.padEnd(14)}  job ${c.jobId.slice(0, 8)}  ${c.queryText}`,
      );
      // The gateway takes the FIRST candidate (closest) that passes the
      // threshold and both guards.
      if (!verdict && above && !blocked) {
        verdict = { hit: true, why: `${c.similarity.toFixed(3)} → job ${c.jobId}` };
      }
    }
  }
  verdict ??= {
    hit: false,
    why: candidates[0]
      ? candidates[0].similarity >= threshold
        ? "the close matches have different numbers or names (a guard blocked them)"
        : `best ${candidates[0].similarity.toFixed(3)} < ${threshold}`
      : "nothing to match",
  };
  console.log(`\nVerdict: ${verdict.hit ? "HIT" : "MISS"} (${verdict.why})`);

  if (values.expect) {
    const ok = (values.expect === "hit") === verdict.hit;
    console.log(ok ? `✅ expected ${values.expect}` : `❌ expected ${values.expect}`);
    process.exitCode = ok ? 0 : 1;
  }
} finally {
  await pool.end();
}
