// pnpm cache:backfill [--dry-run]
// adds query_cache rows for recent completed jobs that aren't indexed yet
import { aiEnvShape, createEmbedder } from "@repo/ai-core";
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import { createDb, queryCache } from "@repo/db";
import {
  CACHE_DEFAULT_TTL_SECONDS,
  ReportSchema,
  cacheSkipReason,
  normaliseUrl,
} from "@repo/shared-types";
import { z } from "zod";

const dryRun = process.argv.includes("--dry-run");
const MAX = 100; // embedQueries batch limit

const env = loadEnv(
  coreEnvSchema.extend({
    ...aiEnvShape,
    CACHE_TTL_SECONDS: z.coerce.number().int().min(60).default(CACHE_DEFAULT_TTL_SECONDS),
  }),
);
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 1 });

try {
  // raw SQL: drizzle-orm isn't a dependency of the root scripts
  const { rows } = await pool.query<{
    id: string;
    query: string;
    url: string | null;
    result: unknown;
    finished_at: Date;
  }>(
    `SELECT DISTINCT ON (coalesce(j.cache_key, j.id::text))
            j.id, j.query, j.url, j.result, j.finished_at
     FROM jobs j
     WHERE j.status = 'completed'
       AND j.finished_at > now() - make_interval(secs => $1)
       AND NOT EXISTS (SELECT 1 FROM query_cache q WHERE q.job_id = j.id)
       AND NOT EXISTS (SELECT 1 FROM job_events e WHERE e.job_id = j.id AND e.type = 'cache_hit')
     ORDER BY coalesce(j.cache_key, j.id::text), j.finished_at DESC`,
    [env.CACHE_TTL_SECONDS],
  );

  const eligible = [];
  console.log(
    `${rows.length} completed job(s) in the last ${env.CACHE_TTL_SECONDS / 3600} h, not indexed yet:`,
  );
  for (const row of rows) {
    const report = ReportSchema.safeParse(row.result);
    const skip = report.success ? cacheSkipReason(report.data, row.query) : "an older report shape";
    console.log(
      `  ${skip ? "skip " : "INDEX"}  ${row.id.slice(0, 8)}  ${row.query.slice(0, 70)}${skip ? `  (${skip})` : ""}`,
    );
    if (!skip) eligible.push(row);
  }
  const batch = eligible.slice(0, MAX);
  if (batch.length === 0 || dryRun) {
    console.log(
      dryRun ? `\nDry run: would index ${batch.length}. Nothing written.` : "\nNothing to index.",
    );
  } else {
    const embedder = createEmbedder({ env });
    // must match the gateway's model and task type or the vectors aren't comparable
    const vectors = await embedder.embedQueries(batch.map((r) => r.query));
    await db.insert(queryCache).values(
      batch.map((r, i) => ({
        jobId: r.id,
        queryText: r.query,
        queryEmbedding: vectors[i]!,
        embeddingModel: embedder.model,
        urlKey: r.url ? normaliseUrl(r.url) : null,
        expiresAt: new Date(r.finished_at.getTime() + env.CACHE_TTL_SECONDS * 1000),
      })),
    );
    console.log(`\n✅ Indexed ${batch.length} job(s) with ${embedder.model} (1 API call).`);
  }
} finally {
  await pool.end();
}
