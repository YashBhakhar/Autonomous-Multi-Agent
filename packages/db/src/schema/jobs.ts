import type { CacheStatus, JobEventType, Report } from "@repo/shared-types";
import { JobStatusSchema } from "@repo/shared-types";
import { relations, sql } from "drizzle-orm";
import {
  bigint,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

// Postgres enum built FROM the Zod enum, so the allowed statuses are defined
// in exactly one place (shared-types). Adding a status there and running
// db:generate produces `ALTER TYPE job_status ADD VALUE ...`.
// `.enum` is Zod's { queued: "queued", ... } object, which pgEnum accepts.
export const jobStatus = pgEnum("job_status", JobStatusSchema.enum);

// Every timestamp is `timestamptz`: stored as UTC, unambiguous across servers.
const timestamptz = () => timestamp({ withTimezone: true, mode: "date" });

/** One research request. A row is created by the gateway, updated by the worker. */
export const jobs = pgTable(
  "jobs",
  {
    id: uuid().primaryKey().defaultRandom(), // gen_random_uuid(), built into Postgres 13+
    query: text().notNull(),
    url: text(), // optional source URL to ingest
    status: jobStatus().notNull().default("queued"),
    // Hash of the normalised input. Lets the gateway find an earlier identical
    // job (exact cache, Phase 8). Not unique: the same query can be re-run.
    cacheKey: text(),
    result: jsonb().$type<Report>(), // the final report, null until completed
    error: text(), // set when status = failed
    promptTokens: integer().notNull().default(0),
    completionTokens: integer().notNull().default(0),

    // --- The cache lookup made for this job (Phase 8.3) ---
    // One submission = one lookup, so the job row IS the lookup log: the
    // gateway fills these when it creates the job. `pnpm cache:report` reads
    // them (hit rate, similarity distribution, near-misses, tokens saved).
    // Null on jobs created before 8.3.
    cacheStatus: text().$type<CacheStatus>(),
    // The CLOSEST earlier question's cosine similarity (semantic lookups
    // only): the match on a hit, the near-miss on a miss.
    cacheSimilarity: real(),
    // The threshold in force at the time: it changes, and old rows must
    // still be readable ("0.91 was a miss then, a hit now").
    cacheThreshold: real(),
    // The closest candidate passed the threshold but a guard rejected it.
    cacheBlockedBy: text().$type<"numbers" | "names">(),
    // The job that candidate came from: the source on a hit, the near-miss on
    // a miss. SET NULL: deleting that job must not delete this one.
    cacheCandidateJobId: uuid().references((): AnyPgColumn => jobs.id, { onDelete: "set null" }),
    // Time spent in the cache lookups (exact + semantic), embedding included.
    cacheLookupMs: integer(),
    // On a hit: the tokens the source job spent, i.e. what this job did NOT
    // spend. An estimate (a fresh run would spend a bit more or less).
    tokensSaved: integer().notNull().default(0),

    createdAt: timestamptz().notNull().defaultNow(),
    startedAt: timestamptz(), // worker picked it up
    finishedAt: timestamptz(), // completed or failed
  },
  (t) => [
    index("jobs_created_at_idx").on(t.createdAt.desc()), // job list, newest first
    index("jobs_cache_key_idx").on(t.cacheKey), // exact-cache lookup
  ],
);

/**
 * Append-only progress log. Each row is one JobEvent (see shared-types).
 * The SSE endpoint replays these to late subscribers before going live.
 */
export const jobEvents = pgTable(
  "job_events",
  {
    // bigint identity, not uuid: it always increases, so "events after id N"
    // is a cheap, correctly ordered query (and works as SSE Last-Event-ID).
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    jobId: uuid()
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }), // delete job -> delete its events
    // Plain text, not a pg enum: event types will grow (Phase 7) and Zod
    // validates them in the app. $type<> still gives compile-time checking.
    type: text().$type<JobEventType>().notNull(),
    // The event-specific fields (step, durationMs, error, ...).
    payload: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    // Replay query: WHERE job_id = $1 AND id > $2 ORDER BY id
    index("job_events_job_id_id_idx").on(t.jobId, t.id),
    // Idempotency, enforced by the database (Phase 4.2). A job can be delivered
    // more than once (retries, stalled jobs), so the worker may emit the same
    // event twice; the worker inserts with ON CONFLICT DO NOTHING.
    // PARTIAL unique indexes: they apply only to rows matching WHERE.
    //  - each PASS of a step completes at most once per job. Phase 7.4: the
    //    Critic loop runs analyst/critic up to 3 times, so the key includes
    //    the iteration (absent = 1, so pre-7.4 events keep their meaning):
    uniqueIndex("job_events_step_completed_uq")
      .on(t.jobId, sql`(payload->>'step')`, sql`coalesce((payload->>'iteration')::int, 1)`)
      .where(sql`type = 'step_completed'`),
    //  - Phase 7.5: one critic_feedback per job and critic pass. The worker
    //    may emit it again after a crash; the repeat is dropped:
    uniqueIndex("job_events_critic_feedback_uq")
      .on(t.jobId, sql`((payload->>'iteration')::int)`)
      .where(sql`type = 'critic_feedback'`),
    //  - each job has at most ONE terminal event, so it can never end as both
    //    completed and failed:
    uniqueIndex("job_events_terminal_uq")
      .on(t.jobId)
      .where(sql`type in ('completed', 'failed')`),
    // step_started is deliberately NOT unique: each attempt really did start
    // the step again, and the timeline shows that as a restart.
  ],
);

// Relations are TypeScript-only (no SQL). They enable nested reads like
// db.query.jobs.findFirst({ with: { events: true } }).
export const jobsRelations = relations(jobs, ({ many }) => ({
  events: many(jobEvents),
}));

export const jobEventsRelations = relations(jobEvents, ({ one }) => ({
  job: one(jobs, { fields: [jobEvents.jobId], references: [jobs.id] }),
}));

// Row types inferred from the tables: Select = what you read, Insert = what you write.
export type Job = typeof jobs.$inferSelect;
export type NewJob = typeof jobs.$inferInsert;
export type JobEventRow = typeof jobEvents.$inferSelect;
export type NewJobEventRow = typeof jobEvents.$inferInsert;
