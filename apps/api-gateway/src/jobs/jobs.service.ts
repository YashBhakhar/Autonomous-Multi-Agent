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

// leaves out result and error, which can be large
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

export interface JobListPage {
  jobs: JobSummary[];
  nextCursor: string | null;
}

// escape LIKE wildcards (% _ \) so user input matches literally
const escapeLike = (text: string) => text.replace(/[\\%_]/g, "\\$&");

export interface CreatedJob {
  job: Job;
  cached: boolean;
}

type CacheLookup = { status: "bypassed" | "skipped" } | ({ status: "miss" } & SemanticMeasurement);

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

@Injectable()
export class JobsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @InjectQueue(RESEARCH_QUEUE) private readonly researchQueue: Queue<ResearchJobData>,
    private readonly exactCache: ExactCacheService,
    private readonly semanticCache: SemanticCacheService,
    @InjectPinoLogger(JobsService.name) private readonly logger: PinoLogger,
  ) {}

  // cache_key is stored on every row so the worker knows which entry to write.
  // on a miss the row is inserted before enqueueing so the worker never sees an unknown id.
  async create(input: JobInput): Promise<CreatedJob> {
    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);
    const cacheKey = exactCacheKey(input);
    let lookup: CacheLookup;
    let entry: PendingCacheEntry | null;

    if (input.bypassCache) {
      // still embed so the fresh answer gets indexed and replaces the old one
      entry = await this.semanticCache.embed(input);
      lookup = { status: "bypassed" };
    } else {
      const exact = await this.exactCache.lookup(cacheKey);
      if (exact) {
        return this.created(await this.createFromCache(input, cacheKey, exact, elapsed()), true);
      }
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

    // job row and pending query_cache row together; the worker activates the cache row later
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
      if (!row) throw new Error("Insert into jobs returned no row");
      if (entry) await tx.insert(queryCache).values({ ...entry, jobId: row.id });
      return row;
    });

    await this.enqueue(job.id);
    return this.created(job, false);
  }

  // assign() tags the rest of this request's log lines with the job's ids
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

  // a hit gets its own row so the job list and stats stay accurate. row and events go in
  // one transaction so the SSE replay finds the terminal event; nothing to publish, the id is brand new.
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
          cacheStatus: hit.kind === "exact" ? "exact_hit" : "semantic_hit",
          cacheSimilarity: hit.similarity ?? null,
          cacheThreshold: hit.kind === "semantic" ? this.semanticCache.threshold : null,
          cacheCandidateJobId: hit.sourceJobId,
          cacheLookupMs: lookupMs,
          tokensSaved: hit.tokensSaved,
          // db clock, same as created_at; node's clock can drift and land before it
          startedAt: sql`now()`,
          finishedAt: sql`now()`,
        })
        .returning();
      if (!job) throw new Error("Insert into jobs returned no row");

      // separate inserts so cache_hit is guaranteed the smaller id; the terminal event must be last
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

  // bullmq jobId = postgres id, so a duplicate add is ignored (idempotent)
  async enqueue(jobId: string): Promise<void> {
    await this.researchQueue.add(RESEARCH_JOB, { jobId }, { jobId });
  }

  async findById(id: string): Promise<Job | undefined> {
    const [job] = await this.db.select().from(jobs).where(eq(jobs.id, id)).limit(1);
    return job;
  }

  async findCitedPassages(job: Job): Promise<CitedPassage[]> {
    const ids = citedChunkIds(job.result);
    if (ids.length === 0) return [];
    const rows = await this.db
      .select({ chunkId: chunks.id, content: chunks.content })
      .from(chunks)
      .where(inArray(chunks.id, ids));
    return inCitationOrder(ids, rows);
  }

  // id breaks created_at ties; limit + 1 detects a next page without a COUNT
  async list({ limit, status, q, cursor }: ListJobsQuery): Promise<JobListPage> {
    const rows = await this.db
      .select({
        ...jobSummaryColumns,
        cursorAt: sql<string>`to_char(${jobs.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(jobs)
      .where(
        and(
          status ? eq(jobs.status, status) : undefined,
          q ? ilike(jobs.query, `%${escapeLike(q)}%`) : undefined,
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
