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

/** A job from the `research` queue: data, return value (none), job name. */
export type ResearchJob = Job<ResearchJobData, void, typeof RESEARCH_JOB>;

/**
 * The workflow steps = the nodes of the research graph (graph/research-graph.ts).
 *  - researcher (7.2): plan → ingest → search → notes. Runs once.
 *  - analyst (7.3): notes → Report draft. Runs once per draft (7.4 loop).
 *  - critic (7.4): draft → Critique. Runs once per draft.
 */
export const STEPS = AGENT_STEPS; // shared with the web timeline (9.2)
type StepName = AgentStep;

/**
 * Which pass of a step a node call is, read from the state BEFORE the call:
 * the analyst is about to write draft n + 1, the critic reviews draft n.
 * A resume restores the saved state (7.6), so the numbers line up with the
 * events the killed run already wrote.
 */
const ITERATION_OF: Record<StepName, (state: ResearchStateType) => number> = {
  researcher: () => 1,
  analyst: (state) => state.iteration + 1,
  critic: (state) => state.iteration,
};

/**
 * Demo markers in the query (7.4), removed before the agents see it:
 *   [demo:weak-draft]  the Analyst's first draft is deliberately weak, so
 *                      the Critic loop visibly revises it.
 * Client project: gate this behind a feature flag or an admin role.
 */
export function parseDemoMarkers(query: string): { query: string; weakFirstDraft: boolean } {
  const weakFirstDraft = /\[demo:weak-draft\]/i.test(query);
  const cleaned = query
    .replace(/\[demo:weak-draft\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return { query: cleaned || query, weakFirstDraft };
}

/**
 * What each step's stored output (its `step_completed` event) must contain:
 * exactly the state keys its node returns. Validated when READ back (Postgres
 * is a process boundary). An output written by an older version of a step
 * (e.g. a pre-7.3 researcher that stored only a Summary) fails here.
 */
const STEP_OUTPUT_SCHEMAS: Record<StepName, z.ZodType<ResearchUpdate>> = {
  researcher: ResearcherOutputSchema,
  // iteration: absent in 7.3 checkpoints (there was only ever one draft).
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
      .length(1), // a node returns only ITS review; the reducer appends it
  }),
};

const now = () => new Date().toISOString();

/** Statuses a job can still be worked on in. `completed`/`failed` are final. */
const OPEN_STATUSES = ["queued", "running"] as const;

/** Records one LLM call's tokens for the current job (see recordUsage). */
export type OnUsage = (usage: LlmUsage) => Promise<void>;

/** The real agent nodes for ONE job. `usageFor(step)` records tokens under that step. */
export interface ResearchAgents {
  researcher: Researcher;
  analyst: Analyst;
  critic: Critic;
}

/** Per-job switches for building the agents (from parseDemoMarkers). */
export interface AgentOptions {
  weakFirstDraft: boolean;
}

export interface ProcessorOptions {
  /**
   * Chance (0..1) that the critic step throws a simulated, retryable error
   * BEFORE its LLM call (no tokens wasted). See FAKE_FAILURE_RATE.
   */
  fakeFailureRate: number;
  /** Injectable so a test can force or prevent a failure. */
  random?: () => number;
  /**
   * Builds the agent nodes for one job. Called once per attempt, so each
   * agent's `onUsage` can record tokens against this job and its step.
   */
  createAgents: (usageFor: (step: StepName) => OnUsage, options: AgentOptions) => ResearchAgents;
  /**
   * Pauses the whole queue for `ms` (the worker's `worker.rateLimit`). When
   * given, a 429 is turned into a queue-wide wait that does NOT count as a
   * failed attempt (7.4). Omitted: a 429 is an ordinary retryable failure.
   */
  rateLimit?: (ms: number) => Promise<void>;
  /**
   * Phase 7.6: where LangGraph saves the graph state after every node
   * (PostgresSaver in the worker, MemorySaver in tests). Thread id = job id,
   * so a re-run of the job (stall, retry, manual retry) resumes where the
   * last one stopped.
   */
  checkpointer: BaseCheckpointSaver;
  /**
   * Phase 8: writes the cache entries for a completed job (exact in Redis,
   * semantic row activated in Postgres), so the gateway can answer the next
   * identical or similar request from this report. Called AFTER the
   * `completed` commit; never throws (see cache-writer.ts).
   * Omitted (the verify harnesses): nothing is cached.
   */
  cacheResult?: CacheResult;
}

/**
 * Builds the processor: the function BullMQ calls once for each ATTEMPT.
 *
 * Contract with BullMQ:
 *  - resolve → the job moves to `completed`.
 *  - throw → BullMQ retries it after a backoff while attempts remain, then moves it to `failed`.
 *  - throw UnrecoverableError → `failed` straight away, never retried.
 *
 * AT-LEAST-ONCE (Phase 4.2): BullMQ may run this more than once for the same
 * job: after a retry, or after a worker died mid-job (a "stalled" job, which
 * goes back to `wait`). So every run must be safe to repeat:
 *  - a job that is already completed in Postgres is not run again, and a
 *    failed one only runs again after a manual retry (it is reopened first);
 *  - the graph resumes from LangGraph's last saved state (7.6), so finished
 *    nodes don't run again;
 *  - the database rejects duplicate step_completed and terminal events
 *    (unique indexes + ON CONFLICT DO NOTHING in the emitter).
 *
 * Phase 7.6, TWO stores with TWO jobs:
 *  - LangGraph's checkpointer (schema `langgraph`) decides WHERE to resume:
 *    the full graph state after each node, loop counter and reviews included.
 *  - `job_events` is the RECORD of what happened (timeline, audit, verify
 *    scripts). `asStep` returns each node's output AS STORED there, so if a
 *    node ever runs twice (a crash after its event but before LangGraph saved
 *    the state), the state still matches the event log.
 *

 * Dependencies are passed in rather than imported, so the processor is easy to test.
 */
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
  // 11.3: every log line written while a job runs (here, in the agents, in
  // ai-core's structured output, in the cache writer) carries its jobId,
  // traceId and attempt, without passing them down. The id is read before
  // validation: a line about INVALID data should still say which job it was.
  return (job: ResearchJob): Promise<void> => {
    const jobId = typeof job.data?.jobId === "string" ? job.data.jobId : undefined;
    return withLogContext({ jobId, attempt: job.attemptsMade + 1 }, () => processResearchJob(job));
  };

  async function processResearchJob(job: ResearchJob): Promise<void> {
    // Redis is a process boundary: validate what comes out of it, just like
    // HTTP input. Bad data won't get better on a retry, so it's unrecoverable.
    // There's no valid jobId, so there's no row to mark as failed.
    const parsed = ResearchJobDataSchema.safeParse(job.data);
    if (!parsed.success) {
      throw new UnrecoverableError(`Invalid job data: ${parsed.error.message}`);
    }
    const { jobId } = parsed.data;
    const attempt = job.attemptsMade + 1; // 1-based, for logs and messages
    const maxAttempts = job.opts.attempts ?? 1;

    // queued → running, or running → running on a retry or after a stall.
    // GUARDED: only from an open status, so a finished job is never reopened by
    // accident (a manual retry of a failed job is handled explicitly below).
    // COALESCE keeps the time of the FIRST start across retries.
    const [row] = await db
      .update(jobs)
      .set({ status: "running", startedAt: sql`coalesce(${jobs.startedAt}, now())` })
      .where(and(eq(jobs.id, jobId), inArray(jobs.status, OPEN_STATUSES)))
      .returning({ query: jobs.query, url: jobs.url, cacheKey: jobs.cacheKey });

    // The user's question and URL: Postgres is the source of truth (Redis holds only the id).
    // cacheKey (8.1): computed by the gateway; where this job's report goes in the exact cache.
    let input: { query: string; url: string | null; cacheKey: string | null };
    if (row) {
      input = row;
    } else {
      // Nothing updated: either the row is missing or the job already finished.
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
        // e.g. the worker committed `completed`, then died before telling
        // BullMQ, or someone pressed Retry on a completed job in Bull Board.
        // The work is done: just acknowledge it.
        logger().info("already completed in Postgres, nothing to do");
        return;
      }
      // `failed`, yet BullMQ delivered it again: BullMQ only does that after a
      // MANUAL retry (Bull Board's Retry button, or job.retry()), so someone
      // asked for it. Reopen the job and carry on below. LangGraph's
      // checkpoints make it resume after the last completed node instead of
      // starting over.
      if (!(await reopenFailedJob(db, jobId))) {
        // Lost a race (e.g. a second retry reopened it first): let BullMQ retry later.
        throw new Error(`Job ${jobId} could not be reopened`);
      }
      logger().info("manual retry: reopened (failed → running)");
      input = existing;
    }
    const { query, url, cacheKey } = input;

    try {
      // ONE TRACE PER JOB (Phase 5.3). The trace id IS the job id, so every
      // attempt of this job (BullMQ retry, stall re-run, manual retry) lands in
      // the same Langfuse trace, each as its own "research-job" root span.
      // Every span and LLM call started inside the callback nests under it.
      const traceMeta = { attempt: String(attempt), maxAttempts: String(maxAttempts) };
      await traceJob(
        jobId,
        { name: "research-job", input: { query, url }, metadata: traceMeta },
        async (trace) => {
          // The pass each step is on, for its llm_usage events (steps run one
          // at a time, so one current value per step is enough).
          const currentIteration: Record<StepName, number> = {
            researcher: 1,
            analyst: 1,
            critic: 1,
          };

          /**
           * Wraps a graph node as a recorded STEP, one pass = (step,
           * iteration): analyst #2 is a different step pass from analyst #1.
           * step_started → run the node → step_completed (with its output)
           * → critic_feedback → return the output AS STORED.
           *
           * Skipping finished nodes is LangGraph's job now (7.6): on a resume
           * it doesn't call this at all for them. Returning the stored copy
           * covers the one gap: a crash AFTER step_completed but BEFORE
           * LangGraph saved the state re-runs the node, the unique index
           * keeps the first step_completed, and the run carries on with
           * that one, so the report always matches the stored notes.
           */
          const asStep =
            (step: StepName, node: ResearchNode): ResearchNode =>
            async (state) => {
              const iteration = ITERATION_OF[step](state);
              currentIteration[step] = iteration;

              const pass = step === "researcher" ? "" : ` #${iteration}`;
              logger().info({ step, iteration, maxAttempts }, `step: ${step}${pass}`);
              // One span per step pass ("analyst #2" in Langfuse). The LLM
              // calls inside become "generations" under it, via the callback
              // getChatModel attached.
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
                // BullMQ-side progress (Bull Board shows it). The events above
                // are the user-facing progress. With the loop it can go back
                // down (critic #1 → analyst #2): it's a hint, not a contract.
                const index = STEPS.indexOf(step);
                await job.updateProgress(Math.round(((index + 1) / STEPS.length) * 100));
                const stored = await loadStepOutput(db, jobId, step, iteration);
                await emitCriticFeedback(stored, iteration);
                return stored;
              });
            };

          /**
           * Phase 7.5: the Critic's verdict as its own event, for the live
           * timeline. Built from the STORED checkpoint (what the loop acts
           * on), AFTER step_completed. Idempotent: a unique index on
           * (job, iteration) turns a repeat into a no-op.
           */
          async function emitCriticFeedback(stored: ResearchUpdate, iteration: number) {
            const critique = stored.critique;
            if (!critique) return; // not a critic step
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
                // A plain Error is RETRYABLE: it stands in for a timeout or a 503
                // from an LLM provider, which may well work next time. Thrown
                // BEFORE the LLM call, so the simulation wastes no tokens.
                if (random() < fakeFailureRate) {
                  throw new Error(`Simulated critic failure (attempt ${attempt}/${maxAttempts})`);
                }
                return agents.critic(state);
              }),
            },
            { checkpointer },
          );

          // 7.6: ONE THREAD PER JOB. LangGraph saves the state under this id
          // after every node. "sync" = the save finishes BEFORE the next node
          // starts (the default "async" saves while the next node runs, so a
          // crash could lose the last node's work). One small write per node
          // is nothing next to a multi-second LLM call.
          const config = {
            configurable: { thread_id: jobId },
            recursionLimit: RESEARCH_RECURSION_LIMIT,
            durability: "sync" as const,
          };
          const saved = await graph.getState(config);
          // `createdAt` is set only when a checkpoint exists for this thread.
          const hasCheckpoint = saved.createdAt !== undefined;
          let final: ResearchStateType;
          if (hasCheckpoint && saved.next.length === 0) {
            // The graph already reached END (the worker died between the last
            // node and the `completed` commit below): no node needs to run.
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
              // A fresh job starts from its input. A resume passes `null`:
              // "carry on from the saved state" (passing the input again
              // would START OVER on top of it).
              final = await graph.invoke(
                hasCheckpoint ? null : { query: demo.query, url: url ?? undefined },
                config,
              );
            } catch (err) {
              // A node's error comes out of invoke() unchanged, so BullMQ still
              // sees our RetryableError / UnrecoverableError. Only the graph's
              // OWN error needs translating (a loop that didn't stop →
              // unrecoverable; the recursion limit is the safety net behind
              // routeAfterCritic's cap, see research-graph.ts).
              throw err instanceof GraphRecursionError ? toJobError(err) : err;
            }
          }
          // The best draft, with how the review ended (passed / unverified).
          const result = chooseFinal(final.reviews);
          logger().info(
            {
              verdict: result.review?.verdict,
              drafts: result.review?.drafts,
              chosenDraft: result.review?.chosenDraft,
            },
            "review finished",
          );

          // running → completed, committed in ONE transaction with the "completed"
          // event AND the result. The gateway relies on this: if it reads
          // status=completed, the completed event is guaranteed to be in
          // job_events for the replay. The status guard + the terminal unique
          // index make it safe to repeat.
          // finishedAt = Postgres's now(), like startedAt (9.1): one clock per
          // row, so the run time on the job page can't come out negative.
          await emit({ type: "completed", jobId, at: now() }, (tx) =>
            tx
              .update(jobs)
              .set({ status: "completed", result, finishedAt: sql`now()` })
              .where(and(eq(jobs.id, jobId), eq(jobs.status, "running"))),
          );
          trace.update({ output: result });

          // 8.1/8.2: offer the report to the caches (exact entry + activate
          // the semantic row). AFTER the commit, so the gateway can only ever
          // find a cache entry whose job is completed with its result in
          // Postgres. A crash between the two just means no entry: the next
          // such request runs again. `query` is the stored one, demo markers
          // included (demo runs are never cached).
          // 8.3: url + sourceId, so a changed page expires answers built
          // from its older version (sourceId → sources.content_hash).
          await cacheResult?.({
            jobId,
            cacheKey,
            report: result,
            query,
            url,
            sourceId: final.sourceId ?? null,
          });

          // 7.6: the job is done, so its saved graph states (one per node,
          // each a full copy of the state) have nothing left to resume.
          // AFTER the commit: a crash before this line leaves them behind,
          // and a re-run returns early ("already completed"). Failed jobs
          // KEEP theirs: a manual retry resumes from them.
          try {
            await checkpointer.deleteThread(jobId);
          } catch (err) {
            logger().warn({ err }, "could not delete its LangGraph checkpoints");
          }
        },
      );
    } catch (err) {
      // Phase 7.4: a 429 is a WAIT, not a failure (see rateLimitWait). Pause
      // the queue for the provider's Retry-After, and hand the job back to
      // BullMQ without spending an attempt.
      const waitMs = rateLimit ? rateLimitWait(err) : undefined;
      if (rateLimit && waitMs !== undefined) {
        logger().warn({ waitMs }, "rate limited: pausing the queue (not counted as an attempt)");
        await rateLimit(waitMs);
        throw Worker.RateLimitError();
      }
      if (isFinalAttempt(job, err)) {
        await recordFailure(emit, jobId, errorMessage(err));
      }
      // Always rethrow: BullMQ decides retry vs failed from the throw. Swallowing
      // the error here would mark the job `completed` in Redis.
      throw err;
    }
  }
}

/**
 * Records one LLM call's tokens (Phase 5.4), in ONE transaction:
 *  - an `llm_usage` event (the per-call detail: step, model, in/out tokens),
 *  - `jobs.prompt_tokens` / `completion_tokens` += the same numbers.
 * So the job's totals always equal the sum of its usage events, and the UI
 * (which sums the events live) always agrees with the row.
 *
 * `col = col + n` is ATOMIC in Postgres: two calls finishing at the same time
 * can't overwrite each other (read-modify-write in JS could lose one).
 *
 * Deliberately NOT idempotent: each call really spent tokens, including a
 * repair call or a call in an attempt that later failed and was retried.
 * Langfuse records every one of those calls too, so the totals match it.
 * No status guard either: tokens are spent whatever state the job is in.
 */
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

/** SQL for an event's iteration, 1 when absent (pre-7.4 events). Matches the unique index. */
const iterationSql = sql<number>`coalesce((${jobEvents.payload}->>'iteration')::int, 1)`;

/**
 * A step pass's output, read back from its `step_completed` event and
 * validated against what that step must provide (STEP_OUTPUT_SCHEMAS).
 * Unrecoverable if missing or invalid: the event can't be rewritten (unique
 * index), so a retry would hit the same row. In practice: a job whose step
 * ran under an older version (e.g. a pre-7.3 researcher), then failed and
 * was retried by hand.
 */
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

/**
 * failed → running for a manual retry, in ONE transaction:
 *  - the status goes back to running, and the error and finish time are cleared;
 *  - the old `failed` event is DELETED. It has to go: the gateway's SSE replay
 *    closes the stream at the first terminal event, and the terminal unique
 *    index allows only one per job, so the new run's `completed` would be
 *    skipped as a "duplicate".
 * The step events are kept (they are the record), and so are the job's
 * LangGraph checkpoints: the run resumes from the last saved node (7.6).
 *
 * Returns false if the job wasn't `failed` any more (someone else reopened it).
 */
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

/**
 * open → failed, in ONE transaction with the "failed" event: the same invariant
 * as `completed`, so the gateway's replay always finds a terminal event.
 *
 * IDEMPOTENT, so it is safe to call more than once and from more than one
 * place (the processor, and the worker's `failed` listener as a backstop):
 * the UPDATE only touches an open job, and the terminal unique index turns a
 * second terminal event into a no-op. A job already `completed` stays completed.
 *
 * Never throws: a failure to record is logged, and the caller's original error
 * is what BullMQ stores.
 */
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
    // Probably Postgres is down. The row stays `running`. Production fix: a
    // sweeper that reconciles old `running` rows with BullMQ.
    logger().error(
      { err: recordErr, ...jobLogFields(jobId) },
      "could not record the failure in Postgres",
    );
  }
}
