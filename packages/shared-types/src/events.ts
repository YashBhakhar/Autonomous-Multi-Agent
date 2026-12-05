import { z } from "zod";
import { CritiqueSchema, FeedbackItemSchema } from "./critique.js";

const baseEvent = {
  jobId: z.uuid(),
  at: z.iso.datetime(),
};

const StepNameSchema = z.string().min(1);

// absent = 1; a retry of the same pass keeps its number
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
  // stored with the checkpoint so a resumed job reuses it instead of calling the LLM again
  output: z.record(z.string(), z.unknown()).optional(),
});

// every call, including repairs and failed attempts; never deduplicated so sums match job totals
const LlmUsageEvent = z.object({
  ...baseEvent,
  type: z.literal("llm_usage"),
  step: StepNameSchema,
  iteration: IterationSchema,
  model: z.string().min(1),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});

// one per (job, iteration), enforced by a unique index
const CriticFeedbackEvent = z.object({
  ...baseEvent,
  type: z.literal("critic_feedback"),
  iteration: z.number().int().positive(),
  pass: z.boolean(),
  checks: CritiqueSchema.shape.checks,
  feedback: z.array(FeedbackItemSchema),
});

// written by the gateway along with the job row; similarity only on semantic hits
const CacheHitEvent = z.object({
  ...baseEvent,
  type: z.literal("cache_hit"),
  kind: z.enum(["exact", "semantic"]),
  sourceJobId: z.uuid(),
  similarity: z.number().min(-1).max(1).optional(),
  matchedQuery: z.string().optional(),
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

export function isTerminalEvent(event: JobEvent): boolean {
  return event.type === "completed" || event.type === "failed";
}
