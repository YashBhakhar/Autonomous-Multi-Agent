import { InvalidEmbeddingError } from "./embeddings.js";
import { StructuredOutputError } from "./structured.js";

// "unknown" is treated as retryable; BullMQ's attempt limit still bounds it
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
  status?: number;
  retryAfterMs?: number;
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

export function classifyLlmError(err: unknown): LlmErrorInfo {
  const e = (err ?? {}) as Record<string, unknown>;
  const message = providerMessage(err);

  if (err instanceof StructuredOutputError || err instanceof InvalidEmbeddingError) {
    return { kind: "invalid_output", retryable: false, message };
  }
  // AbortSignal.timeout() throws a DOMException "TimeoutError"; the Groq SDK has its own class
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

// groq sdk: retryAfterMs; plain http: retry-after(-ms) headers;
// gemini: RetryInfo in errorDetails with retryDelay like "77253s"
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

// value is delta-seconds or an HTTP date; returns ms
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

function providerMessage(err: unknown): string {
  const body = (err as { error?: { error?: { message?: unknown } } } | undefined)?.error;
  const inner = body?.error?.message;
  const text = typeof inner === "string" ? inner : err instanceof Error ? err.message : String(err);
  return text.trim().slice(0, 300) || "Unknown error";
}
