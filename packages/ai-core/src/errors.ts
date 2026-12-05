import { InvalidEmbeddingError } from "./embeddings.js";
import { StructuredOutputError } from "./structured.js";

/*
 * WHICH LLM ERRORS ARE WORTH RETRYING? (Phase 5.5)
 *
 * Retryable: the SAME request may well succeed later.
 *   429 rate_limited   we sent too much, too fast. Wait (Retry-After says how long).
 *   5xx server_error   the provider is overloaded or broken right now.
 *   timeout            no answer within LLM_TIMEOUT_MS (or HTTP 408).
 *   network            connection refused/reset, DNS hiccup.
 *
 * NOT retryable: the same request will fail the same way every time, so a
 * retry only burns time, quota and money.
 *   400 bad_request    malformed request (bad parameter, prompt too long...).
 *   401/403 auth       wrong or revoked API key, no access.
 *   404 not_found      e.g. the model doesn't exist for this key.
 *   invalid_output     the answer failed our Zod schema even after the repair.
 *
 * unknown (anything else, e.g. a bug in our code) is treated as retryable:
 * BullMQ's attempt limit still bounds it, and a transient cause is possible.
 */
export type LlmErrorKind =
  | "rate_limited"
  | "server_error"
  | "timeout"
  | "network"
  | "bad_request"
  | "auth"
  | "not_found"
  | "invalid_output"
  | "unknown";

export interface LlmErrorInfo {
  kind: LlmErrorKind;
  retryable: boolean;
  /** HTTP status, when the provider answered. */
  status?: number;
  /** How long the PROVIDER asked us to wait (Retry-After), when it said. */
  retryAfterMs?: number;
  /** Short, human-readable; the provider's own message when there is one. */
  message: string;
}

const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** Classifies an error thrown by a LangChain model call (Groq, Gemini, Ollama) or by the embedder. */
export function classifyLlmError(err: unknown): LlmErrorInfo {
  const e = (err ?? {}) as Record<string, unknown>;
  const message = providerMessage(err);

  // A malformed answer (wrong schema, wrong vector size) won't fix itself on a retry.
  if (err instanceof StructuredOutputError || err instanceof InvalidEmbeddingError) {
    return { kind: "invalid_output", retryable: false, message };
  }
  // AbortSignal.timeout() → DOMException "TimeoutError". The Groq SDK's own
  // timeout → APIConnectionTimeoutError.
  if (e.name === "TimeoutError" || e.constructor?.name === "APIConnectionTimeoutError") {
    return { kind: "timeout", retryable: true, message };
  }

  const status = typeof e.status === "number" ? e.status : undefined;
  if (status !== undefined) {
    if (status === 429) {
      return {
        kind: "rate_limited",
        retryable: true,
        status,
        retryAfterMs: retryAfterMsOf(e),
        message,
      };
    }
    if (status === 408) return { kind: "timeout", retryable: true, status, message };
    if (status >= 500) return { kind: "server_error", retryable: true, status, message };
    if (status === 401 || status === 403) {
      return { kind: "auth", retryable: false, status, message };
    }
    if (status === 404) return { kind: "not_found", retryable: false, status, message };
    if (status >= 400) return { kind: "bad_request", retryable: false, status, message };
  }

  const code = typeof e.code === "string" ? e.code : undefined;
  const cause = (e.cause ?? {}) as Record<string, unknown>;
  const causeCode = typeof cause.code === "string" ? cause.code : undefined;
  if (
    e.constructor?.name === "APIConnectionError" ||
    (code && NETWORK_CODES.has(code)) ||
    (causeCode && NETWORK_CODES.has(causeCode)) ||
    /fetch failed|socket hang up|network/i.test(message)
  ) {
    return { kind: "network", retryable: true, message };
  }

  return { kind: "unknown", retryable: true, message };
}

/**
 * Retry-After, from wherever the SDK put it:
 *  - Groq SDK: `retryAfterMs` on its RateLimitError (already parsed),
 *  - HTTP headers: `retry-after-ms`, or `retry-after` (seconds or an HTTP date),
 *  - Gemini: google.rpc.RetryInfo in `errorDetails`, e.g. retryDelay "77253s".
 */
function retryAfterMsOf(e: Record<string, unknown>): number | undefined {
  if (typeof e.retryAfterMs === "number" && e.retryAfterMs >= 0) return e.retryAfterMs;

  const headers = e.headers as Headers | Record<string, string> | undefined;
  const header = (name: string) =>
    headers instanceof Headers ? headers.get(name) : (headers?.[name] ?? null);
  const ms = Number(header("retry-after-ms"));
  if (header("retry-after-ms") !== null && Number.isFinite(ms)) return ms;
  const fromHeader = parseRetryAfter(header("retry-after"));
  if (fromHeader !== undefined) return fromHeader;

  const details = Array.isArray(e.errorDetails)
    ? (e.errorDetails as Record<string, unknown>[])
    : [];
  for (const d of details) {
    const delay = typeof d.retryDelay === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(d.retryDelay) : null;
    if (delay) return Math.round(Number(delay[1]) * 1000);
  }
  return undefined;
}

/** HTTP Retry-After: delta-seconds ("7") or an HTTP date. Milliseconds, or undefined. */
export function parseRetryAfter(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** The provider's own error message if the SDK kept the body, else the error message. */
function providerMessage(err: unknown): string {
  const body = (err as { error?: { error?: { message?: unknown } } } | undefined)?.error;
  const inner = body?.error?.message;
  const text = typeof inner === "string" ? inner : err instanceof Error ? err.message : String(err);
  return text.trim().slice(0, 300) || "Unknown error";
}
