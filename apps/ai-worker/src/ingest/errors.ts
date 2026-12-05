/** Why fetching or extracting a source failed. One code per check in safe-fetch/extract. */
export type FetchSourceErrorCode =
  | "invalid_url"
  | "blocked_protocol"
  | "blocked_address"
  | "bad_redirect"
  | "too_many_redirects"
  | "http_status"
  | "unsupported_content_type"
  | "too_large"
  | "timeout"
  | "network"
  | "no_content";

/**
 * A failed fetch, with a machine-readable `code` and whether a retry could help.
 *
 * `retryable` is decided HERE, where the cause is known, so the worker can
 * later map it onto BullMQ (RetryableError vs UnrecoverableError) exactly as
 * it does for LLM errors: an SSRF rejection or a 404 must fail the job at
 * once, a timeout or a 503 deserves another attempt.
 */
export class FetchSourceError extends Error {
  constructor(
    readonly code: FetchSourceErrorCode,
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = "FetchSourceError";
  }
}
