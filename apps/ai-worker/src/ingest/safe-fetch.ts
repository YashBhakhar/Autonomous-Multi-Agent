import { lookup as dnsLookup } from "node:dns";
import type { IncomingMessage } from "node:http";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import { isBlockedAddress } from "./address-policy.js";
import type { AddressPolicy } from "./address-policy.js";
import { FetchSourceError } from "./errors.js";

/** The limits from the blueprint. Each one stops a different abuse (see below). */
export const FETCH_LIMITS = {
  /** Whole fetch: DNS + connect + every redirect hop + body. A slow server can't pin a worker. */
  timeoutMs: 10_000,
  /** Decompressed body size. A 2 GB "page" (or a gzip bomb) can't fill the worker's memory. */
  maxBytes: 5 * 1024 * 1024,
  /** Each hop is a new URL to check; an endless redirect loop can't run forever. */
  maxRedirects: 3,
} as const;

/** Media types we can extract text from. Everything else (PDF, images, JSON, video) is refused. */
export const ALLOWED_MEDIA_TYPES = ["text/html", "text/plain"] as const;
export type AllowedMediaType = (typeof ALLOWED_MEDIA_TYPES)[number];

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = "research-engine/0.1 (learning project)";

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** Which IPs are off-limits. Tests swap this to allow their 127.0.0.1 server. */
  isBlocked?: AddressPolicy;
}

export interface FetchedPage {
  /** The URL the caller asked for. */
  requestedUrl: string;
  /** The URL the body actually came from, after redirects. */
  finalUrl: string;
  /** Every redirect target, in order (empty when there were none). */
  redirects: string[];
  status: number;
  mediaType: AllowedMediaType;
  /** The `charset` parameter of Content-Type, if the server sent one. */
  charset: string | undefined;
  /** Raw (decompressed) bytes. Decoding is the extractor's job: HTML can declare its charset in a <meta> tag. */
  body: Buffer;
}

/**
 * Fetches a user-supplied URL WITHOUT letting the user reach internal systems.
 *
 * Checks, on EVERY hop (the first URL and each redirect target):
 *  1. protocol is http/https (no file:, ftp:, gopher:, data:...);
 *  2. the host's IP is public: an IP literal is checked here, a hostname is
 *     checked inside the socket's DNS lookup (see guardedLookup);
 * then, on the final response:
 *  3. 2xx status, an allowed media type, and the size cap while streaming.
 *
 * Redirects are followed by hand (never automatically), because an automatic
 * redirect would skip checks 1 and 2 for the new URL: a public page that
 * answers `302 Location: http://169.254.169.254/` is the classic SSRF bypass.
 */
export async function safeFetch(
  input: string,
  options: SafeFetchOptions = {},
): Promise<FetchedPage> {
  const timeoutMs = options.timeoutMs ?? FETCH_LIMITS.timeoutMs;
  const maxBytes = options.maxBytes ?? FETCH_LIMITS.maxBytes;
  const maxRedirects = options.maxRedirects ?? FETCH_LIMITS.maxRedirects;
  const isBlocked = options.isBlocked ?? isBlockedAddress;

  // One deadline for the whole fetch, shared by every hop and the body read.
  const signal = AbortSignal.timeout(timeoutMs);
  const redirects: string[] = [];
  let url = parseUrl(input);

  for (;;) {
    assertAllowedUrl(url, isBlocked);
    const res = await request(url, signal, isBlocked, timeoutMs);
    const status = res.statusCode ?? 0;

    if (REDIRECT_STATUSES.has(status)) {
      res.resume(); // discard the redirect's body so the socket is released
      const location = res.headers.location;
      if (!location) {
        throw new FetchSourceError("bad_redirect", `${status} without a Location header`, false);
      }
      if (redirects.length >= maxRedirects) {
        throw new FetchSourceError(
          "too_many_redirects",
          `More than ${maxRedirects} redirects (last: ${url.href})`,
          false,
        );
      }
      url = parseUrl(location, url); // a relative Location resolves against the current URL
      redirects.push(url.href);
      continue; // back to the top: the new URL gets the full set of checks
    }

    if (status < 200 || status >= 300) {
      res.resume();
      // 5xx and 429 may work later; 4xx (404, 403...) will not.
      const retryable = status >= 500 || status === 429;
      throw new FetchSourceError(
        "http_status",
        `${url.href} answered HTTP ${status}`,
        retryable,
        status,
      );
    }

    const { mediaType, charset } = parseContentType(res.headers["content-type"]);
    if (!isAllowedMediaType(mediaType)) {
      res.destroy();
      throw new FetchSourceError(
        "unsupported_content_type",
        `Content-Type "${mediaType || "(none)"}" is not one of ${ALLOWED_MEDIA_TYPES.join(", ")}`,
        false,
      );
    }

    // Cheap early reject when the server is honest about the size. It may not
    // be (or may send no Content-Length at all), so readCapped counts too.
    const declared = Number(res.headers["content-length"]);
    const encoding = (res.headers["content-encoding"] ?? "identity").toLowerCase();
    if (encoding === "identity" && Number.isFinite(declared) && declared > maxBytes) {
      res.destroy();
      throw tooLarge(maxBytes);
    }

    const body = await readCapped(res, encoding, maxBytes, signal, timeoutMs);
    return { requestedUrl: input, finalUrl: url.href, redirects, status, mediaType, charset, body };
  }
}

// --- Checks ------------------------------------------------------------------

function parseUrl(value: string, base?: URL): URL {
  try {
    // WHATWG URL normalises the host: "2130706433", "0x7f.1" and "127.1" all
    // become "127.0.0.1", so the IP check below sees the real address.
    return new URL(value, base);
  } catch {
    throw new FetchSourceError(
      base ? "bad_redirect" : "invalid_url",
      `Invalid URL: ${value}`,
      false,
    );
  }
}

/** Checks 1 and 2 (for IP literals). Throws if the URL may not be fetched. */
function assertAllowedUrl(url: URL, isBlocked: AddressPolicy): void {
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new FetchSourceError(
      "blocked_protocol",
      `Protocol ${url.protocol} is not allowed`,
      false,
    );
  }
  // URL keeps IPv6 hosts in brackets: "[::1]".
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  // An IP literal never goes through DNS, so the socket's lookup hook is never
  // called for it: check it here instead.
  if (isIP(host) !== 0 && isBlocked(host)) throw blockedAddress(host);
}

/**
 * Check 2 for hostnames, done INSIDE the connection's DNS lookup.
 *
 * Why not "dns.lookup() first, then fetch()"? Because fetch would look the
 * name up AGAIN, and an attacker's DNS server can answer a public IP the
 * first time and 127.0.0.1 the second (DNS rebinding, TTL = 0). Here the
 * addresses we check are exactly the ones the socket connects to.
 *
 * If ANY returned address is blocked, the whole name is refused: the socket
 * may pick any of them (Happy Eyeballs tries IPv4 and IPv6 in parallel).
 */
function guardedLookup(isBlocked: AddressPolicy): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "", 0);
      const bad = addresses.find((a) => isBlocked(a.address));
      if (bad) return callback(blockedAddress(bad.address, hostname), "", 0);
      if (options.all) return callback(null, addresses);
      const [first] = addresses;
      if (!first) return callback(new Error(`No addresses for ${hostname}`), "", 0);
      callback(null, first.address, first.family);
    });
  };
}

function parseContentType(header: string | undefined): {
  mediaType: string;
  charset: string | undefined;
} {
  // "text/html; charset=UTF-8" → mediaType "text/html", charset "utf-8"
  const [type = "", ...params] = (header ?? "").split(";");
  const charsetParam = params
    .map((p) => p.trim().split("="))
    .find(([key]) => key?.toLowerCase() === "charset");
  const charset = charsetParam?.[1]
    ?.trim()
    .replace(/^"(.*)"$/, "$1")
    .toLowerCase();
  return { mediaType: type.trim().toLowerCase(), charset: charset || undefined };
}

function isAllowedMediaType(type: string): type is AllowedMediaType {
  return (ALLOWED_MEDIA_TYPES as readonly string[]).includes(type);
}

// --- Transport -----------------------------------------------------------------

/** One GET, no automatic redirects. Resolves when the response headers arrive. */
function request(
  url: URL,
  signal: AbortSignal,
  isBlocked: AddressPolicy,
  timeoutMs: number,
): Promise<IncomingMessage> {
  const client = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(
      url,
      {
        method: "GET",
        headers: {
          "user-agent": USER_AGENT,
          accept: "text/html,text/plain;q=0.9",
          "accept-encoding": "gzip, deflate, br",
        },
        signal, // the shared deadline aborts the socket wherever it is
        lookup: guardedLookup(isBlocked),
        // A fresh connection per request: no pooled socket from an earlier
        // lookup is reused. (HTTPS still verifies the certificate against
        // the HOSTNAME, because we pass the URL, not an IP.)
        agent: false,
      },
      resolve,
    );
    req.on("error", (err) => reject(toFetchError(err, signal, timeoutMs)));
    req.end();
  });
}

/**
 * Reads the body, decompressing it if needed, and stops as soon as it is
 * bigger than `maxBytes`. The DECOMPRESSED size is what counts: 5 MB of gzip
 * can expand to gigabytes (a "zip bomb").
 */
async function readCapped(
  res: IncomingMessage,
  encoding: string,
  maxBytes: number,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Buffer> {
  const stream = decompress(res, encoding);
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > maxBytes) {
        stream.destroy();
        res.destroy();
        throw tooLarge(maxBytes);
      }
      parts.push(buf);
    }
  } catch (err) {
    throw toFetchError(err, signal, timeoutMs);
  }
  return Buffer.concat(parts, size);
}

function decompress(res: IncomingMessage, encoding: string): Readable {
  let inflater: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress;
  switch (encoding) {
    case "identity":
      return res;
    case "gzip":
    case "x-gzip":
      inflater = zlib.createGunzip();
      break;
    case "deflate":
      inflater = zlib.createInflate();
      break;
    case "br":
      inflater = zlib.createBrotliDecompress();
      break;
    default:
      res.destroy();
      throw new FetchSourceError("unsupported_content_type", `Content-Encoding ${encoding}`, false);
  }
  // pipe() does not forward errors: an aborted response must fail the inflater too.
  res.on("error", (err) => inflater.destroy(err));
  return res.pipe(inflater);
}

// --- Errors --------------------------------------------------------------------

/** `hostname` is given when the IP came from DNS, so the message shows both. */
function blockedAddress(ip: string, hostname?: string): FetchSourceError {
  const subject = hostname ? `${hostname} resolves to ${ip}, which is` : `${ip} is`;
  return new FetchSourceError("blocked_address", `${subject} a private/internal address`, false);
}

function tooLarge(maxBytes: number): FetchSourceError {
  return new FetchSourceError("too_large", `Body is larger than ${maxBytes} bytes`, false);
}

/** Maps a transport error to a FetchSourceError, keeping ours as they are. */
function toFetchError(err: unknown, signal: AbortSignal, timeoutMs: number): FetchSourceError {
  if (err instanceof FetchSourceError) return err;
  if (signal.aborted) {
    return new FetchSourceError("timeout", `Fetch took longer than ${timeoutMs} ms`, true);
  }
  const code = (err as NodeJS.ErrnoException).code;
  const message = err instanceof Error ? err.message : String(err);
  // The name doesn't exist: retrying won't create it.
  if (code === "ENOTFOUND") return new FetchSourceError("network", message, false);
  // Connection refused/reset, TLS hiccups...: often transient.
  return new FetchSourceError("network", message, true);
}
