import type { Critique, JobEvent } from "@repo/shared-types";

export interface Step {
  name: string;
  /** analyst/critic pass in the revision loop; 1 for everything else */
  iteration: number;
  status: "running" | "done" | "failed";
  durationMs?: number;
  /** latest start, worker's clock */
  startedAt?: string;
  starts: number;
  tokens?: Tokens;
  critique?: Critique;
}

export interface Tokens {
  input: number;
  output: number;
}

export interface Timeline {
  lastEventId: number;
  steps: Step[];
  outcome: { type: "completed" } | { type: "failed"; error: string } | null;
  tokens: Tokens;
  cached: CachedAnswer | null;
}

export interface CachedAnswer {
  kind: "exact" | "semantic";
  sourceJobId: string;
  /** semantic hits only */
  similarity?: number;
  matchedQuery?: string;
  tokensSaved?: number;
}

export const emptyTimeline: Timeline = {
  lastEventId: 0,
  steps: [],
  outcome: null,
  tokens: { input: 0, output: 0 },
  cached: null,
};

const isPass = (step: Step, event: { step: string; iteration?: number }) =>
  step.name === event.step && step.iteration === (event.iteration ?? 1);

const addTokens = (a: Tokens | undefined, input: number, output: number): Tokens => ({
  input: (a?.input ?? 0) + input,
  output: (a?.output ?? 0) + output,
});

// events can arrive twice (StrictMode double-mount, reconnect overlap); the id check dedupes
export function applyEvent(
  timeline: Timeline,
  { id, event }: { id: number; event: JobEvent },
): Timeline {
  if (id <= timeline.lastEventId) return timeline;
  const next = { ...timeline, lastEventId: id };

  switch (event.type) {
    case "step_started": {
      // a retry or resume restarts the same pass: one row per pass, count the starts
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
      if (existing.status === "done") return next;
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
      // summed across retries: every attempt really spent the tokens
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
        steps: next.steps.map((step) =>
          step.status === "running" ? { ...step, status: "failed" } : step,
        ),
        outcome: { type: "failed", error: event.error },
      };
  }
}
