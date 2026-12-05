import { GraphRecursionError } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { jobLogFields, logger, traceJob, traceStep, withLogContext } from "@repo/ai-core";
import type { LlmUsage } from "@repo/ai-core";
import { jobEvents, jobs } from "@repo/db";
import type { Database } from "@repo/db";
import {
  AGENT_STEPS,
  CritiqueSchema,
  ReportSchema,
  ResearchJobDataSchema,
  ResearcherOutputSchema,
} from "@repo/shared-types";
import type { AgentStep, RESEARCH_JOB, ResearchJobData } from "@repo/shared-types";
import { UnrecoverableError, Worker } from "bullmq";
import type { Job } from "bullmq";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Analyst } from "./agents/analyst.js";
import { chooseFinal } from "./agents/critic.js";
import type { Critic } from "./agents/critic.js";
import type { Researcher } from "./agents/researcher.js";
import type { EmitJobEvent } from "./events.js";
import type { CacheResult } from "./cache-writer.js";
import { RESEARCH_RECURSION_LIMIT, buildResearchGraph } from "./graph/research-graph.js";
import type { ResearchNode } from "./graph/research-graph.js";
import type { ResearchStateType, ResearchUpdate } from "./graph/research-state.js";
import { errorMessage, isFinalAttempt, rateLimitWait, toJobError } from "./retry.js";

export type ResearchJob = Job<ResearchJobData, void, typeof RESEARCH_JOB>;

export const STEPS = AGENT_STEPS;
type StepName = AgentStep;

// the analyst is about to write draft n + 1, the critic reviews draft n
const ITERATION_OF: Record<StepName, (state: ResearchStateType) => number> = {
  researcher: () => 1,
  analyst: (state) => state.iteration + 1,
  critic: (state) => state.iteration,
};

// [demo:weak-draft] makes the analyst's first draft deliberately weak so the critic loop revises it
export function parseDemoMarkers(query: string): { query: string; weakFirstDraft: boolean } {
  const weakFirstDraft = /\[demo:weak-draft\]/i.test(query);
  const cleaned = query
    .replace(/\[demo:weak-draft\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return { query: cleaned || query, weakFirstDraft };
}

const STEP_OUTPUT_SCHEMAS: Record<StepName, z.ZodType<ResearchUpdate>> = {
  researcher: ResearcherOutputSchema,
  // older checkpoints have no iteration (there was only ever one draft)
  analyst: z.object({ report: ReportSchema, iteration: z.number().int().positive().default(1) }),
  critic: z.object({
    critique: CritiqueSchema,
    reviews: z
      .array(
        z.object({
          iteration: z.number().int().positive(),
          report: ReportSchema,
          critique: CritiqueSchema,
        }),
      )
      .length(1), // a node returns only its own review; the reducer appends it
  }),
};

const now = () => new Date().toISOString();

const OPEN_STATUSES = ["queued", "running"] as const;

export type OnUsage = (usage: LlmUsage) => Promise<void>;

export interface ResearchAgents {
  researcher: Researcher;
  analyst: Analyst;
  critic: Critic;
}

export interface AgentOptions {
  weakFirstDraft: boolean;
}

export interface ProcessorOptions {
  fakeFailureRate: number;
  random?: () => number;
  createAgents: (usageFor: (step: StepName) => OnUsage, options: AgentOptions) => ResearchAgents;
  rateLimit?: (ms: number) => Promise<void>;
  checkpointer: BaseCheckpointSaver;
  /** called after the `completed` commit; never throws */
  cacheResult?: CacheResult;
}

// bullmq may run this more than once per job (retries, stalled jobs), so every run
// must be safe to repeat: completed jobs return early, the graph resumes from its
// checkpoint, and unique indexes reject duplicate step and terminal events.
export function createResearchProcessor(
  db: Database,
  emit: EmitJobEvent,
  {
    fakeFailureRate,
    random = Math.random,
    createAgents,
    rateLimit,
    checkpointer,
    cacheResult,
  }: ProcessorOptions,
) {
  return (job: ResearchJob): Promise<void> => {
    const jobId = typeof job.data?.jobId === "string" ? job.data.jobId : undefined;
    return withLogContext({ jobId, attempt: job.attemptsMade + 1 }, () => processResearchJob(job));
  };

  async function processResearchJob(job: ResearchJob): Promise<void> {
    // bad data won't get better on a retry, and there's no valid id to mark as failed
    const parsed = ResearchJobDataSchema.safeParse(job.data);
    if (!parsed.success) {
      throw new UnrecoverableError(`Invalid job data: ${parsed.error.message}`);
    }
    const { jobId } = parsed.data;
    const attempt = job.attemptsMade + 1;
    const maxAttempts = job.opts.attempts ?? 1;

    // only from an open status, so a finished job is never reopened by accident
    const [row] = await db
      .update(jobs)
      .set({ status: "running", startedAt: sql`coalesce(${jobs.startedAt}, now())` })
      .where(and(eq(jobs.id, jobId), inArray(jobs.status, OPEN_STATUSES)))
      .returning({ query: jobs.query, url: jobs.url, cacheKey: jobs.cacheKey });

    let input: { query: string; url: string | null; cacheKey: string | null };
    if (row) {
      input = row;
    } else {
      const [existing] = await db
        .select({
          status: jobs.status,
          query: jobs.query,
          url: jobs.url,
          cacheKey: jobs.cacheKey,
        })
        .from(jobs)
        .where(eq(jobs.id, jobId));
      if (!existing) throw new UnrecoverableError(`Job ${jobId} not found in Postgres`);
      if (existing.status === "completed") {
        // e.g. committed `completed` then died before telling bullmq: just acknowledge it
        logger().info("already completed in Postgres, nothing to do");
        return;
      }
      // bullmq only redelivers a failed job after a manual retry: reopen it and resume
      // from the checkpoints
      if (!(await reopenFailedJob(db, jobId))) {
        // lost a race with another retry: let bullmq retry later
        throw new Error(`Job ${jobId} could not be reopened`);
      }
      logger().info("manual retry: reopened (failed → running)");
      input = existing;
    }
    const { query, url, cacheKey } = input;

    try {
      // trace id = job id, so every attempt of the job lands in the same langfuse trace
      const traceMeta = { attempt: String(attempt), maxAttempts: String(maxAttempts) };
      await traceJob(
        jobId,
        { name: "research-job", input: { query, url }, metadata: traceMeta },
        async (trace) => {
          const currentIteration: Record<StepName, number> = {
            researcher: 1,
            analyst: 1,
            critic: 1,
          };

          // returns the output as stored, not the node's return value: a crash after
          // step_completed but before langgraph saved the state re-runs the node, the unique
          // index keeps the first event, and the run carries on with that one.
          const asStep =
            (step: StepName, node: ResearchNode): ResearchNode =>
            async (state) => {
              const iteration = ITERATION_OF[step](state);
              currentIteration[step] = iteration;

              const pass = step === "researcher" ? "" : ` #${iteration}`;
              logger().info({ step, iteration, maxAttempts }, `step: ${step}${pass}`);
              return traceStep(`${step}${pass}`, async (span) => {
                const startedAt = Date.now();
                await emit({ type: "step_started", jobId, at: now(), step, iteration });

                const output = await node(state);
                span.update({ output });

                await emit({
                  type: "step_completed",
                  jobId,
                  at: now(),
                  step,
                  iteration,
                  durationMs: Date.now() - startedAt,
                  output: Object.keys(output).length > 0 ? output : undefined,
                });
                const index = STEPS.indexOf(step);
                await job.updateProgress(Math.round(((index + 1) / STEPS.length) * 100));
                const stored = await loadStepOutput(db, jobId, step, iteration);
                await emitCriticFeedback(stored, iteration);
                return stored;
              });
            };

          async function emitCriticFeedback(stored: ResearchUpdate, iteration: number) {
            const critique = stored.critique;
            if (!critique) return;
            await emit({
              type: "critic_feedback",
              jobId,
              at: now(),
              iteration,
              pass: critique.pass,
              checks: critique.checks,
              feedback: critique.feedback,
            });
          }

          const demo = parseDemoMarkers(query);
          const agents = createAgents(
            (step) => (usage) => recordUsage(emit, jobId, step, currentIteration[step], usage),
            { weakFirstDraft: demo.weakFirstDraft },
          );
          const graph = buildResearchGraph(
            {
              researcher: asStep("researcher", agents.researcher),
              analyst: asStep("analyst", agents.analyst),
              critic: asStep("critic", async (state) => {
                // a plain error is retryable; thrown before the llm call so it wastes no tokens
                if (random() < fakeFailureRate) {
                  throw new Error(`Simulated critic failure (attempt ${attempt}/${maxAttempts})`);
                }
                return agents.critic(state);
              }),
            },
            { checkpointer },
          );

          // sync durability: the save finishes before the next node starts, so a crash
          // can't lose the last node's work
          const config = {
            configurable: { thread_id: jobId },
            recursionLimit: RESEARCH_RECURSION_LIMIT,
            durability: "sync" as const,
          };
          const saved = await graph.getState(config);
          const hasCheckpoint = saved.createdAt !== undefined;
          let final: ResearchStateType;
          if (hasCheckpoint && saved.next.length === 0) {
            logger().info("resuming: the graph already finished, storing its result");
            final = saved.values as ResearchStateType;
          } else {
            if (hasCheckpoint) {
              const state = saved.values as ResearchStateType;
              const at = saved.next
                .map((n) => `${n} #${ITERATION_OF[n as StepName](state)}`)
                .join(", ");
              logger().info({ next: at }, "resuming from LangGraph checkpoint");
            }
            try {
              // a resume passes null; passing the input again would start over on top of the saved state
              final = await graph.invoke(
                hasCheckpoint ? null : { query: demo.query, url: url ?? undefined },
                config,
              );
            } catch (err) {
              throw err instanceof GraphRecursionError ? toJobError(err) : err;
            }
          }
          const result = chooseFinal(final.reviews);
          logger().info(
            {
              verdict: result.review?.verdict,
              drafts: result.review?.drafts,
              chosenDraft: result.review?.chosenDraft,
            },
            "review finished",
          );

          // status, result and event in one transaction: if the gateway reads completed,
          // the event is already in job_events for the replay
          await emit({ type: "completed", jobId, at: now() }, (tx) =>
            tx
              .update(jobs)
              .set({ status: "completed", result, finishedAt: sql`now()` })
              .where(and(eq(jobs.id, jobId), eq(jobs.status, "running"))),
          );
          trace.update({ output: result });

          // after the commit, so a cache entry always points at a completed job
          await cacheResult?.({
            jobId,
            cacheKey,
            report: result,
            query,
            url,
            sourceId: final.sourceId ?? null,
          });

          // after the commit; failed jobs keep theirs for a manual retry
          try {
            await checkpointer.deleteThread(jobId);
          } catch (err) {
            logger().warn({ err }, "could not delete its LangGraph checkpoints");
          }
        },
      );
    } catch (err) {
      const waitMs = rateLimit ? rateLimitWait(err) : undefined;
      if (rateLimit && waitMs !== undefined) {
        logger().warn({ waitMs }, "rate limited: pausing the queue (not counted as an attempt)");
        await rateLimit(waitMs);
        throw Worker.RateLimitError();
      }
      if (isFinalAttempt(job, err)) {
        await recordFailure(emit, jobId, errorMessage(err));
      }
      // always rethrow: swallowing it would mark the job completed in redis
      throw err;
    }
  }
}

// tokens and the event in one transaction so the totals always match the events.
// deliberately not idempotent: every call really spent tokens, retries included.
async function recordUsage(
  emit: EmitJobEvent,
  jobId: string,
  step: string,
  iteration: number,
  { model, inputTokens, outputTokens }: LlmUsage,
): Promise<void> {
  await emit(
    { type: "llm_usage", jobId, at: now(), step, iteration, model, inputTokens, outputTokens },
    (tx) =>
      tx
        .update(jobs)
        .set({
          promptTokens: sql`${jobs.promptTokens} + ${inputTokens}`,
          completionTokens: sql`${jobs.completionTokens} + ${outputTokens}`,
        })
        .where(eq(jobs.id, jobId)),
  );
}

// 1 when absent (older events); must match the unique index
const iterationSql = sql<number>`coalesce((${jobEvents.payload}->>'iteration')::int, 1)`;

// unrecoverable if missing or invalid: the event can't be rewritten (unique index),
// so a retry would hit the same row
async function loadStepOutput(
  db: Database,
  jobId: string,
  step: StepName,
  iteration: number,
): Promise<ResearchUpdate> {
  const [row] = await db
    .select({ output: sql<unknown>`${jobEvents.payload}->'output'` })
    .from(jobEvents)
    .where(
      and(
        eq(jobEvents.jobId, jobId),
        eq(jobEvents.type, "step_completed"),
        sql`${jobEvents.payload}->>'step' = ${step}`,
        sql`${iterationSql} = ${iteration}`,
      ),
    );
  const parsed = STEP_OUTPUT_SCHEMAS[step].safeParse(row?.output ?? {});
  if (!parsed.success) {
    throw new UnrecoverableError(
      `Job ${jobId}: the stored ${step} #${iteration} output is not valid (written by an older version?): ` +
        parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
    );
  }
  return parsed.data;
}

// the old failed event has to go: the replay stops at the first terminal event and
// only one is allowed per job, so the new `completed` would be dropped as a duplicate
async function reopenFailedJob(db: Database, jobId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [reopened] = await tx
      .update(jobs)
      .set({ status: "running", error: null, finishedAt: null })
      .where(and(eq(jobs.id, jobId), eq(jobs.status, "failed")))
      .returning({ id: jobs.id });
    if (!reopened) return false;
    await tx.delete(jobEvents).where(and(eq(jobEvents.jobId, jobId), eq(jobEvents.type, "failed")));
    return true;
  });
}

// idempotent: called by the processor and by the worker's failed listener as a
// backstop. never throws, so the caller's original error is what bullmq stores.
export async function recordFailure(
  emit: EmitJobEvent,
  jobId: string,
  error: string,
): Promise<void> {
  try {
    await emit({ type: "failed", jobId, at: now(), error }, (tx) =>
      tx
        .update(jobs)
        .set({ status: "failed", error, finishedAt: sql`now()` })
        .where(and(eq(jobs.id, jobId), inArray(jobs.status, OPEN_STATUSES))),
    );
  } catch (recordErr) {
    logger().error(
      { err: recordErr, ...jobLogFields(jobId) },
      "could not record the failure in Postgres",
    );
  }
}
