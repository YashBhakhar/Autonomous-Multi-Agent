import { GraphRecursionError } from "@langchain/langgraph";
import { UnrecoverableError } from "bullmq";
import { describe, expect, it } from "vitest";
import { FetchSourceError } from "./ingest/errors.js";
import {
  MAX_BACKOFF_MS,
  RetryableError,
  errorMessage,
  isFinalAttempt,
  providerAwareBackoff,
  toJobError,
  rateLimitWait,
} from "./retry.js";

// Only the two fields isFinalAttempt reads. `attemptsMade` = attempts that
// already FAILED, as seen from inside the processor.
const job = (attemptsMade: number, attempts?: number) => ({
  attemptsMade,
  opts: attempts === undefined ? {} : { attempts },
});

describe("isFinalAttempt", () => {
  const err = new Error("provider timeout");

  it("retries a plain error while attempts remain", () => {
    expect(isFinalAttempt(job(0, 3), err)).toBe(false); // attempt 1 of 3
    expect(isFinalAttempt(job(1, 3), err)).toBe(false); // attempt 2 of 3
  });

  it("gives up on the last attempt", () => {
    expect(isFinalAttempt(job(2, 3), err)).toBe(true); // attempt 3 of 3
  });

  it("treats a job without `attempts` as one try", () => {
    expect(isFinalAttempt(job(0), err)).toBe(true);
  });

  it("gives up on UnrecoverableError even with attempts left", () => {
    expect(isFinalAttempt(job(0, 3), new UnrecoverableError("bad input"))).toBe(true);
  });

  it("recognises an UnrecoverableError by name", () => {
    const foreign = Object.assign(new Error("bad input"), { name: "UnrecoverableError" });
    expect(isFinalAttempt(job(0, 3), foreign)).toBe(true);
  });
});

describe("errorMessage", () => {
  it("uses the Error message", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
  });

  it("stringifies a non-Error throw", () => {
    expect(errorMessage("plain string")).toBe("plain string");
  });

  it("never returns an empty string (the failed event requires one)", () => {
    expect(errorMessage(new Error("  "))).toBe("Unknown error");
  });
});

// --- Phase 5.5 ---------------------------------------------------------------

/** Shaped like the Groq SDK's errors (see the 5.5 probe against the fake server). */
const apiError = (status: number, extra = {}) =>
  Object.assign(new Error(`${status} provider error`), {
    status,
    headers: new Headers(),
    ...extra,
  });

describe("toJobError", () => {
  it("429 → RetryableError carrying the provider's Retry-After", () => {
    const out = toJobError(apiError(429, { retryAfterMs: 7_000 }));
    expect(out).toBeInstanceOf(RetryableError);
    expect((out as RetryableError).retryAfterMs).toBe(7_000);
    expect(out.message).toMatch(/^LLM rate_limited 429:/);
  });

  it("5xx and timeouts → RetryableError", () => {
    expect(toJobError(apiError(503))).toBeInstanceOf(RetryableError);
    expect(toJobError(new DOMException("aborted", "TimeoutError"))).toBeInstanceOf(RetryableError);
  });

  it("400 / 401 / 404 → UnrecoverableError: fail now, keep the remaining attempts unused", () => {
    for (const status of [400, 401, 404]) {
      const out = toJobError(apiError(status));
      expect(out).toBeInstanceOf(UnrecoverableError);
      expect(isFinalAttempt(job(0, 3), out)).toBe(true); // even on attempt 1 of 3
    }
  });

  it("a Retry-After beyond 5 min (quota exhausted) → UnrecoverableError", () => {
    const out = toJobError(apiError(429, { retryAfterMs: 77_253_000 }));
    expect(out).toBeInstanceOf(UnrecoverableError);
    expect(out.message).toMatch(/quota exhausted/);
  });
});

describe("providerAwareBackoff", () => {
  const noJitter = providerAwareBackoff(() => 0);
  const jobWith = (delay: number) => ({ opts: { backoff: { type: "provider-aware", delay } } });
  const backoff = (n: number, err?: Error) =>
    noJitter(n, "provider-aware", err, jobWith(2_000) as never);

  it("is exponential (2 s, 4 s) for errors without a Retry-After", () => {
    expect(backoff(1, new Error("x"))).toBe(2_000);
    expect(backoff(2, new Error("x"))).toBe(4_000);
  });

  it("never retries sooner than the provider's Retry-After", () => {
    expect(backoff(1, new RetryableError("429", 7_000))).toBe(7_000); // 7 s > 2 s
    expect(backoff(2, new RetryableError("429", 1_000))).toBe(4_000); // 4 s > 1 s
  });

  it("caps the delay at 5 min", () => {
    expect(backoff(1, new RetryableError("429", 60 * 60_000))).toBe(MAX_BACKOFF_MS);
  });

  it("adds up to 20 % jitter", () => {
    const maxJitter = providerAwareBackoff(() => 1);
    expect(maxJitter(1, "provider-aware", new Error("x"), jobWith(2_000) as never)).toBe(2_400);
  });
});

describe("toJobError for research steps (7.2)", () => {
  it("makes a graph that didn't stop looping unrecoverable (7.4)", () => {
    const err = toJobError(new GraphRecursionError("Recursion limit of 8 reached"));
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err.message).toContain("Graph loop did not stop");
  });

  it("maps a FetchSourceError by its own retryable flag", () => {
    const blocked = toJobError(new FetchSourceError("blocked_address", "10.0.0.1", false));
    expect(blocked).toBeInstanceOf(UnrecoverableError);
    expect(blocked.message).toBe("Source blocked_address: 10.0.0.1");
    expect(toJobError(new FetchSourceError("timeout", "slow", true))).toBeInstanceOf(
      RetryableError,
    );
  });

  it("keeps an error that was already translated (no double classification)", () => {
    const fatal = new UnrecoverableError("LLM invalid_output: ...");
    const retry = new RetryableError("LLM rate_limit 429", 5_000);
    expect(toJobError(fatal)).toBe(fatal);
    expect(toJobError(retry)).toBe(retry);
  });
});

describe("rateLimitWait (7.4: a 429 is a wait, not a failure)", () => {
  it("returns the Retry-After (+ a 500 ms margin) for a rate limit only", () => {
    expect(rateLimitWait(new RetryableError("429", 1_140, true))).toBe(1_640);
    expect(rateLimitWait(new RetryableError("429, no Retry-After", undefined, true))).toBe(10_500);
    expect(rateLimitWait(new RetryableError("503", 2_000))).toBeUndefined();
    expect(rateLimitWait(new Error("plain"))).toBeUndefined();
  });

  it("toJobError marks a 429 as rate-limited, and a 503 as not", () => {
    const status = (code: number) => Object.assign(new Error(`HTTP ${code}`), { status: code });
    expect((toJobError(status(429)) as RetryableError).rateLimited).toBe(true);
    expect((toJobError(status(503)) as RetryableError).rateLimited).toBe(false);
  });
});
