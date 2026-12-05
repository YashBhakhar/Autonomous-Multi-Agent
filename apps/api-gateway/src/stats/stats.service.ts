import type { Database } from "@repo/db";
import type { Stats } from "@repo/shared-types";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { DB } from "../database/database.module.js";
import { buildStats } from "./stats.js";
import type { Row } from "./stats.js";

/** A duration in milliseconds, from a Postgres interval. */
const ms = (interval: ReturnType<typeof sql>) => sql`extract(epoch from (${interval})) * 1000`;

/**
 * How long the person waited for the report, in ms. The gateway creates the
 * job row AFTER the cache lookup (~0.5 s: it embeds the question), so
 * finished_at - created_at alone misses it, and is 0 for a cache hit (both
 * timestamps come from one transaction's now()). Add the measured lookup back.
 */
const answerMs = sql`${ms(sql`j.finished_at - j.created_at`)} + coalesce(j.cache_lookup_ms, 0)`;

/** Answered from a cache: no step ran, so it's left out of run times and failure rates. */
const isHit = sql`coalesce(j.cache_status in ('exact_hit', 'semantic_hit'), false)`;

/**
 * Phase 9.4: the stats page's numbers, straight from Postgres.
 *
 * Raw SQL rather than the query builder: this is reporting (FILTER clauses,
 * percentiles, JSON fields), where SQL is the clearer language.
 *
 * All four queries run in ONE read-only REPEATABLE READ transaction: they see
 * the same snapshot of the database, so the numbers agree with each other. (In
 * the default READ COMMITTED, a job finishing between two queries could be
 * "running" in one and "completed" in the next.) `now()` is the
 * transaction's start time, so the window is the same for all four, too.
 */
@Injectable()
export class StatsService {
  constructor(@Inject(DB) private readonly db: Database) {}

  async get(days: number | null): Promise<Stats> {
    // Jobs SUBMITTED in the window. Every query filters the same way.
    const inWindow =
      days === null ? sql`true` : sql`j.created_at >= now() - make_interval(days => ${days})`;

    return this.db.transaction(
      async (tx) => {
        const rows = async (query: ReturnType<typeof sql>) =>
          (await tx.execute(query)).rows as Row[];

        const [overview] = await rows(sql`
          select
            now() as generated_at,
            count(*) as total,
            count(*) filter (where j.status = 'completed') as completed,
            count(*) filter (where j.status = 'failed') as failed,
            count(*) filter (where j.status in ('queued', 'running')) as in_progress,
            min(j.created_at) filter (where j.status in ('queued', 'running')) as oldest_in_progress_at,
            count(*) filter (where j.cache_status = 'exact_hit') as exact_hits,
            count(*) filter (where j.cache_status = 'semantic_hit') as semantic_hits,
            count(*) filter (where j.cache_status = 'miss') as misses,
            count(*) filter (where j.cache_status = 'bypassed') as bypassed,
            count(*) filter (where j.cache_status = 'skipped') as skipped,
            count(*) filter (where j.cache_status is null) as untracked,
            coalesce(sum(j.prompt_tokens), 0) as prompt_tokens,
            coalesce(sum(j.completion_tokens), 0) as completion_tokens,
            coalesce(sum(j.tokens_saved), 0) as tokens_saved,
            count(*) filter (where j.status in ('completed', 'failed') and not ${isHit}) as finished_runs,
            -- Medians and 95th percentiles, not only averages: one 60 s
            -- outlier moves an average a lot and a median not at all.
            percentile_cont(0.5) within group (order by ${ms(sql`j.started_at - j.created_at`)})
              filter (where j.started_at is not null and not ${isHit}) as queue_p50_ms,
            percentile_cont(0.5) within group (order by ${answerMs})
              filter (where j.status = 'completed' and not ${isHit}) as run_answer_p50_ms,
            percentile_cont(0.95) within group (order by ${answerMs})
              filter (where j.status = 'completed' and not ${isHit}) as run_answer_p95_ms,
            percentile_cont(0.5) within group (order by ${answerMs})
              filter (where j.status = 'completed' and ${isHit}) as cache_answer_p50_ms
          from jobs j
          where ${inWindow}
        `);

        // One row per completed PASS of a step (the worker measures durationMs).
        const steps = await rows(sql`
          select e.payload->>'step' as step,
                 count(*) as passes,
                 avg((e.payload->>'durationMs')::float8) as avg_ms,
                 percentile_cont(0.5) within group (order by (e.payload->>'durationMs')::float8) as p50_ms,
                 percentile_cont(0.95) within group (order by (e.payload->>'durationMs')::float8) as p95_ms,
                 max((e.payload->>'durationMs')::float8) as max_ms
          from job_events e
          join jobs j on j.id = e.job_id
          where e.type = 'step_completed' and ${inWindow}
          group by 1
        `);

        // Tokens per step: llm_usage events include retries and repairs.
        const usage = await rows(sql`
          select e.payload->>'step' as step,
                 sum((e.payload->>'inputTokens')::bigint + (e.payload->>'outputTokens')::bigint) as tokens
          from job_events e
          join jobs j on j.id = e.job_id
          where e.type = 'llm_usage' and ${inWindow}
          group by 1
        `);

        const failures = await rows(sql`
          select j.error, count(*) as count
          from jobs j
          where j.status = 'failed' and ${inWindow}
          group by j.error
        `);

        return buildStats({ days, overview: overview ?? {}, steps, usage, failures });
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }
}
