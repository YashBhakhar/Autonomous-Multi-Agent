import { jobLogFields } from "@repo/ai-core";
import { chunks, jobEvents, jobs, queryCache, toJobEventRow } from "@repo/db";
import type { Database, Job } from "@repo/db";
import { RESEARCH_JOB, RESEARCH_QUEUE } from "@repo/shared-types";
import type { CitedPassage, JobInput, ResearchJobData } from "@repo/shared-types";
import { InjectQueue } from "@nestjs/bullmq";
import { Inject, Injectable } from "@nestjs/common";
import { Queue } from "bullmq";
import { and, desc, eq, ilike, inArray, sql } from "drizzle-orm";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { exactCacheKey } from "../cache/cache-key.js";
import type { CacheHit } from "../cache/cached-report.js";
import { ExactCacheService } from "../cache/exact-cache.service.js";
import { SemanticCacheService } from "../cache/semantic-cache.service.js";
import type { PendingCacheEntry, SemanticMeasurement } from "../cache/semantic-cache.service.js";
import { DB } from "../database/database.module.js";
import { citedChunkIds, inCitationOrder } from "./cited-passages.js";
import { encodeCursor } from "./job-cursor.js";
import type { ListJobsQuery } from "./jobs.schemas.js";

/**
 * The columns the job list needs (9.1: status, timing, tokens, cache). Leaves
 * out `result` (the report: kilobytes per row) and `error` (can be long).
 */
const jobSummaryColumns = {
  id: jobs.id,
  query: jobs.query,
  url: jobs.url,
  status: jobs.status,
  createdAt: jobs.createdAt,
  startedAt: jobs.startedAt,
  finishedAt: jobs.finishedAt,
  promptTokens: jobs.promptTokens,
  completionTokens: jobs.completionTokens,
  cacheStatus: jobs.cacheStatus,
  tokensSaved: jobs.tokensSaved,
};
export type JobSummary = Pick<Job, keyof typeof jobSummaryColumns>;

/** One page of `GET /jobs`. `nextCursor` is null on the last page. */
export interface JobListPage {
  jobs: JobSummary[];
  nextCursor: string | null;
}

/** `%`, `_` and `\` are wildcards/escape in LIKE: match them literally. */
const escapeLike = (text: string) => text.replace(/[\\%_]/g, "\\$&");

/** What `create` did: queued a new run, or answered from the cache. */
export interface CreatedJob {
  job: Job;
  cached: boolean;
}

/** The lookup record of a job that RUNS (a hit's is written in createFromCache). */
type CacheLookup = { status: "bypassed" | "skipped" } | ({ status: "miss" } & SemanticMeasurement);

/** CacheLookup → the jobs columns that store it (Phase 8.3). */
function lookupColumns(lookup: CacheLookup) {
  if (lookup.status !== "miss") return { cacheStatus: lookup.status };
  return {
    cacheStatus: lookup.status,
    cacheSimilarity: lookup.similarity,
    cacheThreshold: lookup.threshold,
    cacheBlockedBy: lookup.blockedBy,
    cacheCandidateJobId: lookup.candidateJobId,
  };
}

/**
 * A PROVIDER: @Injectable() tells Nest it can create this class and inject it.
 * Holds the data access, so the controller stays a thin HTTP layer.
 */
@Injectable()
export class JobsService {
  // `Database` is a type, so it needs an explicit token (@Inject(DB)).
  constructor(
    @Inject(DB) private readonly db: Database,
    // @InjectQueue resolves the token that BullModule.registerQueue created.
    @InjectQueue(RESEARCH_QUEUE) private readonly researchQueue: Queue<ResearchJobData>,
    private readonly exactCache: ExactCacheService,
    private readonly semanticCache: SemanticCacheService,
    // 11.3: pino directly (not Nest's Logger), for real fields and assign().
    @InjectPinoLogger(JobsService.name) private readonly logger: PinoLogger,
  ) {}

  /**
   * Phase 8: check the caches FIRST, cheapest first (exact, then semantic).
   *  - HIT: create a job that is already completed, with a copy of the
   *    earlier report. Nothing is queued, no LLM call, 0 tokens.
   *  - MISS: 1. insert the row (status `queued`, the column default),
   *          2. put a job on the `research` queue for the worker.
   * Either way the row stores `cache_key`, so the worker knows which cache
   * entry to write when the job completes, and 8.3/9.4 can measure hits.
   *
   * Order matters on a miss: the row exists BEFORE the queue job, so a fast
   * worker can never pick up an id that isn't in Postgres yet.
   */
  async create(input: JobInput): Promise<CreatedJob> {
    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);
    const cacheKey = exactCacheKey(input);
    let lookup: CacheLookup;
    let entry: PendingCacheEntry | null;

    if (input.bypassCache) {
      // 8.3: "skip the cache". Read NEITHER cache, but still embed: the fresh
      // answer is indexed like any other, and replaces the old one.
      entry = await this.semanticCache.embed(input);
      lookup = { status: "bypassed" };
    } else {
      // 1. EXACT (8.1): ~5 ms, no API call. Most repeats end here.
      const exact = await this.exactCache.lookup(cacheKey);
      if (exact) {
        return this.created(await this.createFromCache(input, cacheKey, exact, elapsed()), true);
      }
      // 2. SEMANTIC (8.2): one embedding call (~500 ms), then pgvector.
      entry = await this.semanticCache.embed(input);
      if (!entry) {
        lookup = { status: "skipped" };
      } else {
        const semantic = await this.semanticCache.search(entry);
        if (semantic.hit) {
          const job = await this.createFromCache(input, cacheKey, semantic.hit, elapsed());
          return this.created(job, true);
        }
        lookup = { status: "miss", ...semantic.measurement };
      }
    }

    // 3. MISS (or bypass): the job row, with its lookup record, and its
    // PENDING semantic-cache row (the vector we just paid for), in ONE
    // transaction: both exist, or neither. The worker activates the cache
    // row if the report turns out cacheable.
    const job = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(jobs)
        .values({
          query: input.query,
          url: input.url,
          cacheKey,
          ...lookupColumns(lookup),
          cacheLookupMs: elapsed(),
        })
        .returning();
      // `returning()` always gives one row for one insert. The check satisfies
      // noUncheckedIndexedAccess (row: Job | undefined).
      if (!row) throw new Error("Insert into jobs returned no row");
      if (entry) await tx.insert(queryCache).values({ ...entry, jobId: row.id });
      return row;
    });

    await this.enqueue(job.id);
    return this.created(job, false);
  }

  /**
   * 8.3: ONE log line per submission, from the job row the lookup was stored
   * in. No question text. 11.3: real fields (it was JSON inside a string), and
   * from here on every line of this request, its final request line
   * included, carries the new job's jobId and traceId.
   */
  private created(job: Job, cached: boolean): CreatedJob {
    this.logger.assign(jobLogFields(job.id));
    this.logger.info(
      {
        cacheLookup: {
          status: job.cacheStatus,
          similarity: job.cacheSimilarity === null ? null : Number(job.cacheSimilarity.toFixed(4)),
          threshold: job.cacheThreshold,
          blockedBy: job.cacheBlockedBy,
          candidateJobId: job.cacheCandidateJobId,
          tokensSaved: job.tokensSaved,
          lookupMs: job.cacheLookupMs,
        },
      },
      cached ? "job created from the cache" : "job created and queued",
    );
    return { job, cached };
  }

  /**
   * A cache hit becomes a NEW job, not a redirect to the old one: every
   * submission has its own row (its own time, 0 tokens, and later a user),
   * so the job list, the stats page (9.4) and the hit rate (8.3) stay honest.
   *
   * ONE transaction: the completed row + `cache_hit` + `completed` events.
   * The same invariant as the worker's: whoever reads status=completed finds
   * the terminal event in job_events, so the SSE replay ends the stream.
   * Nothing is published on Redis: the id was created just now, so no
   * browser can be subscribed to it yet. The replay delivers both events.
   */
  private async createFromCache(
    input: JobInput,
    cacheKey: string,
    hit: CacheHit,
    lookupMs: number,
  ) {
    return this.db.transaction(async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({
          query: input.query,
          url: input.url,
          cacheKey,
          status: "completed",
          result: hit.report,
          // 8.3: the lookup record, and what this hit did not spend.
          cacheStatus: hit.kind === "exact" ? "exact_hit" : "semantic_hit",
          cacheSimilarity: hit.similarity ?? null,
          cacheThreshold: hit.kind === "semantic" ? this.semanticCache.threshold : null,
          cacheCandidateJobId: hit.sourceJobId,
          cacheLookupMs: lookupMs,
          tokensSaved: hit.tokensSaved,
          // Postgres's clock, like created_at's default: ONE clock per row.
          // `new Date()` here would be Node's clock, which can be off from
          // the DB server's (120 ms between Windows and WSL, measured), and
          // finished_at could then come BEFORE created_at.
          startedAt: sql`now()`,
          finishedAt: sql`now()`,
        })
        .returning();
      if (!job) throw new Error("Insert into jobs returned no row");

      // Two INSERTs, not one multi-row INSERT: the replay orders events by
      // id, and only separate statements guarantee cache_hit gets the
      // smaller id (the terminal event must come last).
      const at = job.createdAt.toISOString();
      await tx.insert(jobEvents).values(
        toJobEventRow({
          type: "cache_hit",
          jobId: job.id,
          at,
          kind: hit.kind,
          sourceJobId: hit.sourceJobId,
          similarity: hit.similarity,
          matchedQuery: hit.matchedQuery,
          tokensSaved: hit.tokensSaved,
        }),
      );
      await tx.insert(jobEvents).values(toJobEventRow({ type: "completed", jobId: job.id, at }));
      return job;
    });
  }

  /**
   * Adds the BullMQ job with `jobId` = the Postgres id. BullMQ ignores an add
   * whose jobId already exists in the queue, so calling this twice (a retry
   * after a timeout, a double click, a re-enqueue script) can't create two runs.
   */
  async enqueue(jobId: string): Promise<void> {
    await this.researchQueue.add(RESEARCH_JOB, { jobId }, { jobId });
  }

  async findById(id: string): Promise<Job | undefined> {
    const [job] = await this.db.select().from(jobs).where(eq(jobs.id, id)).limit(1);
    return job;
  }

  /**
   * Phase 9.3: the text of every passage the job's report cites, so the page
   * can expand a citation. Only this job's citations (see cited-passages.ts).
   * At most ~24 chunks (8 findings × 3), each ≤ ~800 tokens: one query.
   */
  async findCitedPassages(job: Job): Promise<CitedPassage[]> {
    const ids = citedChunkIds(job.result);
    if (ids.length === 0) return [];
    const rows = await this.db
      .select({ chunkId: chunks.id, content: chunks.content })
      .from(chunks)
      .where(inArray(chunks.id, ids));
    return inCitationOrder(ids, rows);
  }

  /**
   * Newest first, optionally filtered, one page at a time (9.1).
   *
   * Keyset pagination (see job-cursor.ts): `id` breaks ties between jobs
   * created in the same microsecond, so the order is TOTAL and no row can
   * fall between two pages. We fetch `limit + 1` rows: the extra row only
   * answers "is there another page?", without a second COUNT query.
   */
  async list({ limit, status, q, cursor }: ListJobsQuery): Promise<JobListPage> {
    const rows = await this.db
      .select({
        ...jobSummaryColumns,
        // Full-precision created_at for the cursor (a Date would cut it to ms).
        cursorAt: sql<string>`to_char(${jobs.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(jobs)
      .where(
        // `and()` skips undefined, so each filter applies only when given.
        and(
          status ? eq(jobs.status, status) : undefined,
          q ? ilike(jobs.query, `%${escapeLike(q)}%`) : undefined,
          // A ROW comparison: (a, b) < (x, y) means a < x, or a = x and b < y.
          cursor
            ? sql`(${jobs.createdAt}, ${jobs.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(jobs.createdAt), desc(jobs.id))
      .limit(limit + 1);

    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      jobs: page.map(({ cursorAt: _cursorAt, ...job }) => job),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({ createdAt: last.cursorAt, id: last.id })
          : null,
    };
  }
}
