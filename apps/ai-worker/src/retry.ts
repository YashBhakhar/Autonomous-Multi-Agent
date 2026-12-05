import { GraphRecursionError } from "@langchain/langgraph";
import { classifyLlmError } from "@repo/ai-core";
import { UnrecoverableError } from "bullmq";
import type { Job, MinimalJob } from "bullmq";
import { FetchSourceError } from "./ingest/errors.js";

export class RetryableError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
    /** a 429: nothing failed, the provider said slow down */
    readonly rateLimited = false,
  ) {
    super(message);
    this.name = "RetryableError";
  }
}

// a longer retry-after usually means the quota is used up: fail now rather than park the job for hours
export const MAX_RETRY_AFTER_MS = 5 * 60_000;
export const MAX_BACKOFF_MS = 5 * 60_000;

export function toJobError(err: unknown): Error {
  // already translated: classifying it again would see an unknown error,
  // call it retryable and undo an UnrecoverableError
  if (err instanceof RetryableError || err instanceof UnrecoverableError) return err;

  if (err instanceof FetchSourceError) {
    const label = `Source ${err.code}: ${err.message}`;
    return err.retryable ? new RetryableError(label) : new UnrecoverableError(label);
  }

  // a loop that didn't stop is a routing bug; a retry would loop and spend tokens again
  if (err instanceof GraphRecursionError) {
    return new UnrecoverableError(`Graph loop did not stop: ${err.message}`);
  }

  const info = classifyLlmError(err);
  const label = `LLM ${info.kind}${info.status ? ` ${info.status}` : ""}: ${info.message}`;
  if (!info.retryable) return new UnrecoverableError(label);
  if (info.retryAfterMs !== undefined && info.retryAfterMs > MAX_RETRY_AFTER_MS) {
    const minutes = Math.round(info.retryAfterMs / 60_000);
    return new UnrecoverableError(
      `${label} (provider asks to wait ${minutes} min: quota exhausted, not retrying)`,
    );
  }
  return new RetryableError(label, info.retryAfterMs, info.kind === "rate_limited");
}

// 429s are routine (a job needs ~15-20k tokens, groq's free tier allows 8k/min), so
// they don't spend an attempt: the processor pauses the queue and throws
// Worker.RateLimitError, which puts the job back in wait without bumping attemptsMade.
export function rateLimitWait(err: unknown): number | undefined {
  if (!(err instanceof RetryableError) || !err.rateLimited) return undefined;
  // +500 ms so the retry doesn't land just before the provider's window resets
  return (err.retryAfterMs ?? DEFAULT_RATE_LIMIT_WAIT_MS) + 500;
}
export const DEFAULT_RATE_LIMIT_WAIT_MS = 10_000;

// rate-limit waits don't count as attempts, so cap total starts too. checked when
// the job is picked up, so the worker's failed listener records it, not the processor.
export const MAX_STARTED_ATTEMPTS = 12;

// delay = max(exponential, retry-after) + 0-20% jitter, capped at MAX_BACKOFF_MS.
// jitter stops jobs that hit the same 429 from all retrying at the same moment.
// attemptsMade includes the current failure: 1 before the first retry.
export function providerAwareBackoff(random: () => number = Math.random) {
  return (attemptsMade: number, _type?: string, err?: Error, job?: MinimalJob): number => {
    const backoff = job?.opts.backoff;
    const base = (typeof backoff === "object" ? backoff.delay : backoff) ?? 2_000;
    const exponential = base * 2 ** Math.max(0, attemptsMade - 1);
    const retryAfter = (err as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
    const delay = Math.max(exponential, typeof retryAfter === "number" ? retryAfter : 0);
    return Math.round(Math.min(delay, MAX_BACKOFF_MS) * (1 + 0.2 * random()));
  };
}

// call from inside the processor: attemptsMade counts only attempts that already
// failed, bullmq bumps it after the throw. mirrors Job.shouldRetryJob.
export function isFinalAttempt(job: Pick<Job, "attemptsMade" | "opts">, err: unknown): boolean {
  // match by name too, like bullmq does, in case another copy of the library built it
  if (
    err instanceof UnrecoverableError ||
    (err instanceof Error && err.name === "UnrecoverableError")
  ) {
    return true;
  }
  const maxAttempts = job.opts.attempts ?? 1;
  return job.attemptsMade + 1 >= maxAttempts;
}

export function errorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  // the failed event schema requires a non-empty string
  return message.trim() || "Unknown error";
}
