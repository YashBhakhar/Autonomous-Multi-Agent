import { z } from "zod";
import { CritiqueSchema, FeedbackItemSchema } from "./critique.js";

// Fields every event carries. Spread into each variant below.
const baseEvent = {
  jobId: z.uuid(),
  at: z.iso.datetime(), // ISO-8601 timestamp, e.g. "2026-11-16T10:00:00.000Z"
};

// A workflow step. A free string for now (the fake steps in Phase 3);
// narrowed to "researcher" | "analyst" | "critic" in Phase 7.
const StepNameSchema = z.string().min(1);

/**
 * Which pass of a step this is (Phase 7.4). The Critic loop runs the Analyst
 * and the Critic up to 3 times per job: analyst #2 is the first revision.
 * Absent = 1 (every event written before 7.4, and steps that never repeat).
 * A RETRY of the same pass keeps the same number: it is the same work again.
 */
const IterationSchema = z.number().int().positive().optional();

const StepStartedEvent = z.object({
  ...baseEvent,
  type: z.literal("step_started"),
  step: StepNameSchema,
  iteration: IterationSchema,
});

const StepCompletedEvent = z.object({
  ...baseEvent,
  type: z.literal("step_completed"),
  step: StepNameSchema,
  iteration: IterationSchema,
  durationMs: z.number().int().nonnegative(),
  // What the step produced (e.g. the Summary from Phase 5.2). Stored WITH the
  // checkpoint, so a resumed job can read an earlier step's result instead of
  // calling the LLM again. Each step validates its own output against its own
  // schema; here it's only "some JSON object". Fake steps have none.
  output: z.record(z.string(), z.unknown()).optional(),
});

/**
 * One LLM call's token usage (Phase 5.4). Emitted after EVERY call, including
 * repair calls and calls in attempts that later failed: those tokens were
 * really spent (and Langfuse records them too). NOT deduplicated, for the same
 * reason. The worker adds the same numbers to jobs.prompt_tokens and
 * jobs.completion_tokens in the same transaction, so the sum of these events
 * always equals the job's totals.
 */
const LlmUsageEvent = z.object({
  ...baseEvent,
  type: z.literal("llm_usage"),
  step: StepNameSchema,
  iteration: IterationSchema,
  model: z.string().min(1),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});

/**
 * What the Critic said about one draft (Phase 7.5), for the live timeline.
 * Emitted once per critic pass, from the STORED checkpoint, so it always
 * matches the critique the loop acted on. Exactly one per (job, iteration):
 * a unique index + ON CONFLICT DO NOTHING drop a repeat after a crash.
 */
const CriticFeedbackEvent = z.object({
  ...baseEvent,
  type: z.literal("critic_feedback"),
  iteration: z.number().int().positive(),
  pass: z.boolean(),
  checks: CritiqueSchema.shape.checks,
  feedback: z.array(FeedbackItemSchema),
});

/**
 * The job was answered from a cache (Phase 8), so no step ran and no tokens
 * were spent. Written by the GATEWAY, in one transaction with the new job row
 * and its `completed` event. `sourceJobId` is the job that did the work; its
 * report was copied into this job's result.
 *  - exact (8.1): the same normalised query (and URL).
 *  - semantic (8.2): a SIMILAR query; `similarity` is the cosine similarity
 *    (0..1) and `matchedQuery` the earlier question it matched.
 */
const CacheHitEvent = z.object({
  ...baseEvent,
  type: z.literal("cache_hit"),
  kind: z.enum(["exact", "semantic"]),
  sourceJobId: z.uuid(),
  similarity: z.number().min(-1).max(1).optional(),
  matchedQuery: z.string().optional(),
  // Phase 8.3: what the source job spent, so what this hit did NOT spend.
  tokensSaved: z.number().int().nonnegative().optional(),
});

const JobCompletedEvent = z.object({
  ...baseEvent,
  type: z.literal("completed"),
});

const JobFailedEvent = z.object({
  ...baseEvent,
  type: z.literal("failed"),
  error: z.string().min(1),
});

/**
 * Every progress event the worker emits. Stored in `job_events`, published on
 * Redis `job:{id}:events`, and streamed to the browser over SSE.
 * The `type` field decides which other fields exist.
 */
export const JobEventSchema = z.discriminatedUnion("type", [
  StepStartedEvent,
  StepCompletedEvent,
  LlmUsageEvent,
  CriticFeedbackEvent,
  CacheHitEvent,
  JobCompletedEvent,
  JobFailedEvent,
]);
export type JobEvent = z.infer<typeof JobEventSchema>;
export type JobEventType = JobEvent["type"];

/** A terminal event ends the job, so the SSE stream can close. */
export function isTerminalEvent(event: JobEvent): boolean {
  return event.type === "completed" || event.type === "failed";
}
