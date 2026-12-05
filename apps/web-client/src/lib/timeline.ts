import type { Critique, JobEvent } from "@repo/shared-types";

export interface Step {
  name: string;
  /**
   * Which pass of the step (Phase 7.4): the Critic loop runs analyst and
   * critic up to 3 times, and each pass gets its own row. 1 for steps that
   * run once, and for events written before 7.4.
   */
  iteration: number;
  status: "running" | "done" | "failed";
  durationMs?: number;
  /**
   * When the LATEST start of this step happened (the event's `at`, the
   * worker's clock). 9.2: a running step shows a live "running for 12 s".
   */
  startedAt?: string;
  /** How many times this step started. Above 1 = retried or resumed after a crash. */
  starts: number;
  /** LLM tokens this step used, summed over all its calls and attempts. Absent = no LLM call. */
  tokens?: Tokens;
  /** Critic rows only (7.5): what the Critic said about this draft. */
  critique?: Critique;
}

export interface Tokens {
  input: number;
  output: number;
}

export interface Timeline {
  /** Highest event id applied. Anything at or below it is a duplicate. */
  lastEventId: number;
  /** In the order the steps started. */
  steps: Step[];
  outcome: { type: "completed" } | { type: "failed"; error: string } | null;
  /** Total LLM tokens for the job: the sum of its llm_usage events (= jobs.prompt/completion_tokens). */
  tokens: Tokens;
  /** Phase 8: answered from a cache (no steps ran), and which job did the work. */
  cached: CachedAnswer | null;
}

export interface CachedAnswer {
  kind: "exact" | "semantic";
  sourceJobId: string;
  /** Semantic only (8.2): cosine similarity, and the earlier question it matched. */
  similarity?: number;
  matchedQuery?: string;
  /** 8.3: what the source job spent, so what this hit did not spend. */
  tokensSaved?: number;
}

export const emptyTimeline: Timeline = {
  lastEventId: 0,
  steps: [],
  outcome: null,
  tokens: { input: 0, output: 0 },
  cached: null,
};

/** Same step AND same pass. Events without an iteration are pass 1. */
const isPass = (step: Step, event: { step: string; iteration?: number }) =>
  step.name === event.step && step.iteration === (event.iteration ?? 1);

const addTokens = (a: Tokens | undefined, input: number, output: number): Tokens => ({
  input: (a?.input ?? 0) + input,
  output: (a?.output ?? 0) + output,
});

/**
 * Folds one SSE event into the timeline. A pure function (no React, no DOM),
 * so it's unit-tested on its own and used as a `useReducer` reducer.
 *
 * Events can arrive twice: React StrictMode opens the stream twice in dev, and
 * a reconnect may overlap what was already received. The id check makes
 * applying an event idempotent.
 */
export function applyEvent(
  timeline: Timeline,
  { id, event }: { id: number; event: JobEvent },
): Timeline {
  if (id <= timeline.lastEventId) return timeline;
  const next = { ...timeline, lastEventId: id };

  switch (event.type) {
    case "step_started": {
      // The worker runs a job at least once, so a step can start again (a retry,
      // or a resume after the worker died). Keep ONE row per step PASS, and
      // count the starts. A new pass (analyst #2) is a new row, not a restart.
      const existing = next.steps.find((step) => isPass(step, event));
      if (!existing) {
        const row: Step = {
          name: event.step,
          iteration: event.iteration ?? 1,
          status: "running",
          starts: 1,
          startedAt: event.at,
        };
        return { ...next, steps: [...next.steps, row] };
      }
      if (existing.status === "done") return next; // a late duplicate: done stays done
      return {
        ...next,
        steps: next.steps.map((step) =>
          step === existing
            ? { ...step, status: "running", starts: step.starts + 1, startedAt: event.at }
            : step,
        ),
      };
    }
    case "step_completed":
      return {
        ...next,
        steps: next.steps.map((step) =>
          isPass(step, event) && step.status === "running"
            ? { ...step, status: "done", durationMs: event.durationMs }
            : step,
        ),
      };
    case "llm_usage":
      // One LLM call's tokens. Summed, never replaced: a retried step really
      // spent tokens on every attempt. The id check above stops double counting.
      return {
        ...next,
        tokens: addTokens(next.tokens, event.inputTokens, event.outputTokens),
        steps: next.steps.map((step) =>
          isPass(step, event)
            ? { ...step, tokens: addTokens(step.tokens, event.inputTokens, event.outputTokens) }
            : step,
        ),
      };
    case "critic_feedback": {
      // Phase 7.5: the verdict on draft n belongs to the "critic #n" row.
      const { pass, checks, feedback } = event;
      return {
        ...next,
        steps: next.steps.map((step) =>
          isPass(step, { step: "critic", iteration: event.iteration })
            ? { ...step, critique: { pass, checks, feedback } }
            : step,
        ),
      };
    }
    case "cache_hit": {
      const { kind, sourceJobId, similarity, matchedQuery, tokensSaved } = event;
      return { ...next, cached: { kind, sourceJobId, similarity, matchedQuery, tokensSaved } };
    }
    case "completed":
      return { ...next, outcome: { type: "completed" } };
    case "failed":
      return {
        ...next,
        // Whatever was in progress is where it failed. Don't leave a spinner on it.
        steps: next.steps.map((step) =>
          step.status === "running" ? { ...step, status: "failed" } : step,
        ),
        outcome: { type: "failed", error: event.error },
      };
  }
}
