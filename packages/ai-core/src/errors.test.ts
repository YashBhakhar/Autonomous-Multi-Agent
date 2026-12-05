import { describe, expect, it } from "vitest";

import { classifyLlmError, parseRetryAfter } from "./errors.js";
import { StructuredOutputError } from "./structured.js";

/** An error shaped like the Groq SDK's APIError subclasses (see the 5.5 probe). */
function apiError(status: number, headers: Record<string, string> = {}, extra = {}) {
  return Object.assign(new Error(`${status} {"error":{"message":"provider says no"}}`), {
    status,
    headers: new Headers(headers),
    error: { error: { message: "provider says no", type: "x" } },
    ...extra,
  });
}

describe("classifyLlmError", () => {
  it("429: retryable, and keeps the Groq SDK's parsed retryAfterMs", () => {
    const info = classifyLlmError(apiError(429, { "retry-after": "7" }, { retryAfterMs: 7000 }));
    expect(info).toMatchObject({ kind: "rate_limited", retryable: true, status: 429 });
    expect(info.retryAfterMs).toBe(7000);
    expect(info.message).toBe("provider says no"); // the provider's message, not the raw JSON
  });

  it("429: reads the Retry-After header when the SDK didn't parse it", () => {
    expect(classifyLlmError(apiError(429, { "retry-after": "12" })).retryAfterMs).toBe(12_000);
    expect(classifyLlmError(apiError(429, { "retry-after-ms": "1500" })).retryAfterMs).toBe(1500);
  });

  it("429: reads Gemini's RetryInfo (e.g. daily quota exhausted)", () => {
    const gemini = Object.assign(new Error("[429 Too Many Requests] quota"), {
      status: 429,
      errorDetails: [
        { "@type": "type.googleapis.com/google.rpc.QuotaFailure" },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "77253s" },
      ],
    });
    expect(classifyLlmError(gemini).retryAfterMs).toBe(77_253_000);
  });

  it("429 without any hint: retryable, retryAfterMs undefined", () => {
    expect(classifyLlmError(apiError(429)).retryAfterMs).toBeUndefined();
  });

  it.each([500, 502, 503, 504])("%i: server_error, retryable", (status) => {
    expect(classifyLlmError(apiError(status))).toMatchObject({
      kind: "server_error",
      retryable: true,
    });
  });

  it("timeout (AbortSignal.timeout → DOMException TimeoutError): retryable", () => {
    const err = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(classifyLlmError(err)).toMatchObject({ kind: "timeout", retryable: true });
    expect(classifyLlmError(apiError(408))).toMatchObject({ kind: "timeout", retryable: true });
  });

  it("network failure: retryable", () => {
    const refused = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    });
    expect(classifyLlmError(refused)).toMatchObject({ kind: "network", retryable: true });
  });

  it.each([
    [400, "bad_request"],
    [422, "bad_request"],
    [401, "auth"],
    [403, "auth"],
    [404, "not_found"],
  ] as const)("%i: %s, NOT retryable", (status, kind) => {
    expect(classifyLlmError(apiError(status))).toMatchObject({ kind, retryable: false, status });
  });

  it("schema failure after the repair: invalid_output, NOT retryable", () => {
    const err = new StructuredOutputError("Summary", ["keyQuestions: too small"], 2);
    expect(classifyLlmError(err)).toMatchObject({ kind: "invalid_output", retryable: false });
  });

  it("anything else: unknown, retryable (BullMQ's attempt limit still bounds it)", () => {
    expect(classifyLlmError(new Error("weird"))).toMatchObject({
      kind: "unknown",
      retryable: true,
      message: "weird",
    });
  });
});

describe("parseRetryAfter", () => {
  it("parses delta-seconds and HTTP dates", () => {
    const now = Date.parse("2026-11-19T10:00:00Z");
    expect(parseRetryAfter("7", now)).toBe(7000);
    expect(parseRetryAfter("0.5", now)).toBe(500);
    expect(parseRetryAfter("Thu, 19 Nov 2026 10:00:30 GMT", now)).toBe(30_000);
    expect(parseRetryAfter("Thu, 19 Nov 2026 09:00:00 GMT", now)).toBe(0); // in the past
  });

  it("ignores missing or garbage values", () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("")).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
  });
});
