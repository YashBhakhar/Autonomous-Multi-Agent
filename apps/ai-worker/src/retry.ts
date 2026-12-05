import { GraphRecursionError } from "@langchain/langgraph";
import { classifyLlmError } from "@repo/ai-core";
import { UnrecoverableError } from "bullmq";
import type { Job, MinimalJob } from "bullmq";
import { FetchSourceError } from "./ingest/errors.js";

// --- Provider errors → BullMQ (Phase 5.5) ------------------------------------

/**
 * A failure worth retrying, carrying how long the provider asked us to wait
 * (Retry-After). BullMQ hands the thrown error to the backoff strategy below,
 * which is how that wait reaches the scheduling of the next attempt.
 */
export class RetryableError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs?: number,
    /** A 429: the provider said "slow down", nothing failed (see rateLimitWait). */
    readonly rateLimited = false,
  ) {
    super(message);
    this.name = "RetryableError";
  }
}

/**
 * Longest Retry-After we are willing to honour. A provider asking for more is
 * usually saying "your quota is used up" (Gemini's free tier said 77253 s,
 * about 21 h, in Phase 5.1). Parking the job for hours helps nobody: fail it
 * now with a clear message instead.
 */
export const MAX_RETRY_AFTER_MS = 5 * 60_000;
/** Upper bound for any computed backoff. */
export const MAX_BACKOFF_MS = 5 * 60_000;

/**
 * Translates an error from an LLM call into what BullMQ understands:
 *  - not retryable (400, 401/403, 404, schema failure) → UnrecoverableError:
 *    the job fails NOW, without spending its remaining attempts;
 *  - retryable but Retry-After > MAX_RETRY_AFTER_MS → UnrecoverableError;
 *  - retryable (429, 5xx, timeout, network, unknown) → RetryableError, with
 *    the provider's Retry-After for the backoff strategy.
 */
export function toJobError(err: unknown): Error {
  // Already translated (e.g. by summarise, inside a node that translates its
  // whole body again): keep the decision. Classifying it again would see an
  // unknown error and call it retryable, undoing an UnrecoverableError.
  if (err instanceof RetryableError || err instanceof UnrecoverableError) return err;

  // Phase 7.2: fetching the job's URL. The ingest code already decided
  // `retryable` where the cause was known (SSRF block, 404 → no; timeout, 503 → yes).
  if (err instanceof FetchSourceError) {
    const label = `Source ${err.code}: ${err.message}`;
    return err.retryable ? new RetryableError(label) : new UnrecoverableError(label);
  }

  // Phase 7.4: the graph hit its recursion limit. A loop that didn't stop is
  // a bug in the routing, and a retry would loop (and spend tokens) again.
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

// --- Rate limits are waits, not failures (Phase 7.4) ------------------------

/**
 * The Critic loop needs up to 8 LLM calls per job, ~15–20k tokens, and
 * Groq's free tier allows 8,000 tokens PER MINUTE. So a 429 is now NORMAL,
 * and it doesn't mean anything failed. Measured live: three 429s used up all
 * 3 attempts and failed a job whose work was fine.
 *
 * So a 429 no longer spends an attempt. The processor pauses the queue
 * (worker.rateLimit: EVERY job waits, which is right, because the limit is
 * per account, not per job) and throws Worker.RateLimitError(): BullMQ puts
 * the job back in `wait` WITHOUT incrementing attemptsMade. The checkpoints
 * make it resume at the step that was rate-limited.
 *
 * Returns how long to pause, or undefined if `err` is not a rate limit.
 */
export function rateLimitWait(err: unknown): number | undefined {
  if (!(err instanceof RetryableError) || !err.rateLimited) return undefined;
  // No Retry-After: a cautious default. A small margin on top, so the
  // retry doesn't land a few ms before the provider's window resets.
  return (err.retryAfterMs ?? DEFAULT_RATE_LIMIT_WAIT_MS) + 500;
}
export const DEFAULT_RATE_LIMIT_WAIT_MS = 10_000;

/**
 * The cap on rate-limit waits: BullMQ's `maxStartedAttempts` (a worker
 * option) fails a job that has STARTED more often than this, whatever the
 * reason. attemptsMade (3) still caps real failures; this caps everything,
 * so a job can't be rate-limited forever. A job is checked when it is
 * picked up, so the processor never runs and the worker's `failed`
 * listener records the failure.
 */
export const MAX_STARTED_ATTEMPTS = 12;

/**
 * BullMQ custom backoff strategy, registered as the worker's
 * `settings.backoffStrategy` and selected by jobs whose
 * `backoff.type` is PROVIDER_AWARE_BACKOFF (set by the gateway).
 *
 *   delay = max(exponential, Retry-After) + 0-20 % jitter, capped at MAX_BACKOFF_MS
 *
 *  - exponential: base × 2^(n-1) → 2 s, 4 s for base 2 s (as before 5.5);
 *  - Retry-After: the provider knows best when it will accept us again, and
 *    retrying earlier just earns another 429;
 *  - jitter: spreads retries out, so many jobs that hit the same 429 at the
 *    same moment don't all retry at the same moment (a "thundering herd").
 *
 * `attemptsMade` counts failed attempts INCLUDING this one: 1 before the 1st retry.
 */
export function providerAwareBackoff(random: () => number = Math.random) {
  return (attemptsMade: number, _type?: string, err?: Error, job?: MinimalJob): number => {
    const backoff = job?.opts.backoff;
    const base = (typeof backoff === "object" ? backoff.delay : backoff) ?? 2_000;
    const exponential = base * 2 ** Math.max(0, attemptsMade - 1);
    // Duck-typed: any error carrying retryAfterMs counts, whoever built it.
    const retryAfter = (err as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
    const delay = Math.max(exponential, typeof retryAfter === "number" ? retryAfter : 0);
    return Math.round(Math.min(delay, MAX_BACKOFF_MS) * (1 + 0.2 * random()));
  };
}

// --- Attempt bookkeeping ------------------------------------------------------

/**
 * Will BullMQ give up on this job if the CURRENT attempt throws `err`?
 *
 * Call it from inside the processor, while the attempt is still running. At
 * that point `job.attemptsMade` counts the attempts that have ALREADY failed
 * (0 on the first run). BullMQ increments it only after the processor throws.
 *
 * This mirrors BullMQ's own check (`Job.shouldRetryJob`): retry only while
 * `attemptsMade + 1 < attempts` and the error is not an UnrecoverableError.
 * Two other ways BullMQ can stop: a custom backoff that returns -1 (not
 * used), and `maxStartedAttempts` (used since 7.4, see MAX_STARTED_ATTEMPTS).
 * The started-limit is checked when the job is picked up, before the
 * processor runs, so this function can't see it coming: the worker's
 * `failed` listener records that failure instead.
 */
export function isFinalAttempt(job: Pick<Job, "attemptsMade" | "opts">, err: unknown): boolean {
  // Match by name too: BullMQ does, and it covers an error built by a different copy of the library.
  if (
    err instanceof UnrecoverableError ||
    (err instanceof Error && err.name === "UnrecoverableError")
  ) {
    return true;
  }
  const maxAttempts = job.opts.attempts ?? 1; // no `attempts` option = one try
  return job.attemptsMade + 1 >= maxAttempts;
}

/** Turns whatever was thrown into a message that fits `jobs.error` and the `failed` event. */
export function errorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  // The `failed` event schema requires a non-empty string.
  return message.trim() || "Unknown error";
}
