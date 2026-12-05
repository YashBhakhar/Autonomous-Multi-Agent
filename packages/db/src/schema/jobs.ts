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

// built from the zod enum so statuses are defined once (shared-types)
export const jobStatus = pgEnum("job_status", JobStatusSchema.enum);

const timestamptz = () => timestamp({ withTimezone: true, mode: "date" });

export const jobs = pgTable(
  "jobs",
  {
    id: uuid().primaryKey().defaultRandom(),
    query: text().notNull(),
    url: text(),
    status: jobStatus().notNull().default("queued"),
    // not unique: the same query can be re-run
    cacheKey: text(),
    result: jsonb().$type<Report>(),
    error: text(),
    promptTokens: integer().notNull().default(0),
    completionTokens: integer().notNull().default(0),

    // the cache lookup made for this job (null on older rows)
    cacheStatus: text().$type<CacheStatus>(),
    // similarity of the closest earlier question: the match on a hit, the near-miss on a miss
    cacheSimilarity: real(),
    // stored per row because the threshold changes over time
    cacheThreshold: real(),
    cacheBlockedBy: text().$type<"numbers" | "names">(),
    // set null: deleting the candidate job must not delete this one
    cacheCandidateJobId: uuid().references((): AnyPgColumn => jobs.id, { onDelete: "set null" }),
    cacheLookupMs: integer(),
    // estimate: what the source job spent
    tokensSaved: integer().notNull().default(0),

    createdAt: timestamptz().notNull().defaultNow(),
    startedAt: timestamptz(),
    finishedAt: timestamptz(),
  },
  (t) => [
    index("jobs_created_at_idx").on(t.createdAt.desc()),
    index("jobs_cache_key_idx").on(t.cacheKey),
  ],
);

export const jobEvents = pgTable(
  "job_events",
  {
    // identity, not uuid: monotonic ids make "events after N" cheap and work as Last-Event-ID
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    jobId: uuid()
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    // text, not a pg enum: event types keep growing and zod validates them
    type: text().$type<JobEventType>().notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    // replay query: WHERE job_id = $1 AND id > $2 ORDER BY id
    index("job_events_job_id_id_idx").on(t.jobId, t.id),
    // partial unique indexes for idempotency: jobs get redelivered and the worker
    // inserts with ON CONFLICT DO NOTHING. iteration defaults to 1 for older events
    uniqueIndex("job_events_step_completed_uq")
      .on(t.jobId, sql`(payload->>'step')`, sql`coalesce((payload->>'iteration')::int, 1)`)
      .where(sql`type = 'step_completed'`),
    uniqueIndex("job_events_critic_feedback_uq")
      .on(t.jobId, sql`((payload->>'iteration')::int)`)
      .where(sql`type = 'critic_feedback'`),
    uniqueIndex("job_events_terminal_uq")
      .on(t.jobId)
      .where(sql`type in ('completed', 'failed')`),
    // step_started is deliberately not unique: each retry really restarts the step
  ],
);

export const jobsRelations = relations(jobs, ({ many }) => ({
  events: many(jobEvents),
}));

export const jobEventsRelations = relations(jobEvents, ({ one }) => ({
  job: one(jobs, { fields: [jobEvents.jobId], references: [jobs.id] }),
}));

export type Job = typeof jobs.$inferSelect;
export type NewJob = typeof jobs.$inferInsert;
export type JobEventRow = typeof jobEvents.$inferSelect;
export type NewJobEventRow = typeof jobEvents.$inferInsert;
