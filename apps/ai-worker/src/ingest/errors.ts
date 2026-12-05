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
