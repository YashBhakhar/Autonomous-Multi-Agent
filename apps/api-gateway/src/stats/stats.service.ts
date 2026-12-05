import type { Database } from "@repo/db";
import type { Stats } from "@repo/shared-types";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { DB } from "../database/database.module.js";
import { buildStats } from "./stats.js";
import type { Row } from "./stats.js";

const ms = (interval: ReturnType<typeof sql>) => sql`extract(epoch from (${interval})) * 1000`;

// the row is created after the cache lookup, so add the lookup time back in
const answerMs = sql`${ms(sql`j.finished_at - j.created_at`)} + coalesce(j.cache_lookup_ms, 0)`;

// cache hits are excluded from run times and failure rates
const isHit = sql`coalesce(j.cache_status in ('exact_hit', 'semantic_hit'), false)`;

// repeatable read so all four queries see the same snapshot and the numbers agree
@Injectable()
export class StatsService {
  constructor(@Inject(DB) private readonly db: Database) {}

  async get(days: number | null): Promise<Stats> {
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

        // llm_usage includes retries and repairs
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
