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

export const FETCH_LIMITS = {
  // whole fetch: dns, connect, every redirect hop and the body
  timeoutMs: 10_000,
  // decompressed, so a gzip bomb is caught too
  maxBytes: 5 * 1024 * 1024,
  maxRedirects: 3,
} as const;

export const ALLOWED_MEDIA_TYPES = ["text/html", "text/plain"] as const;
export type AllowedMediaType = (typeof ALLOWED_MEDIA_TYPES)[number];

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = "research-engine/0.1 (learning project)";

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  // tests swap this to allow their 127.0.0.1 server
  isBlocked?: AddressPolicy;
}

export interface FetchedPage {
  requestedUrl: string;
  finalUrl: string;
  redirects: string[];
  status: number;
  mediaType: AllowedMediaType;
  charset: string | undefined;
  // not decoded here: html can declare its charset in a <meta> tag
  body: Buffer;
}

// redirects are followed by hand so every hop gets the protocol/address checks,
// otherwise a public page could 302 to http://169.254.169.254/
export async function safeFetch(
  input: string,
  options: SafeFetchOptions = {},
): Promise<FetchedPage> {
  const timeoutMs = options.timeoutMs ?? FETCH_LIMITS.timeoutMs;
  const maxBytes = options.maxBytes ?? FETCH_LIMITS.maxBytes;
  const maxRedirects = options.maxRedirects ?? FETCH_LIMITS.maxRedirects;
  const isBlocked = options.isBlocked ?? isBlockedAddress;

  const signal = AbortSignal.timeout(timeoutMs);
  const redirects: string[] = [];
  let url = parseUrl(input);

  for (;;) {
    assertAllowedUrl(url, isBlocked);
    const res = await request(url, signal, isBlocked, timeoutMs);
    const status = res.statusCode ?? 0;

    if (REDIRECT_STATUSES.has(status)) {
      res.resume(); // drain so the socket is released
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
      url = parseUrl(location, url);
      redirects.push(url.href);
      continue;
    }

    if (status < 200 || status >= 300) {
      res.resume();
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

    // early reject only; content-length can lie, readCapped enforces the real cap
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

function parseUrl(value: string, base?: URL): URL {
  try {
    // URL normalises "2130706433", "0x7f.1", "127.1" to 127.0.0.1 before the ip check
    return new URL(value, base);
  } catch {
    throw new FetchSourceError(
      base ? "bad_redirect" : "invalid_url",
      `Invalid URL: ${value}`,
      false,
    );
  }
}

function assertAllowedUrl(url: URL, isBlocked: AddressPolicy): void {
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new FetchSourceError(
      "blocked_protocol",
      `Protocol ${url.protocol} is not allowed`,
      false,
    );
  }
  // ipv6 hosts come bracketed: [::1]
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  // ip literals skip dns, so guardedLookup never sees them
  if (isIP(host) !== 0 && isBlocked(host)) throw blockedAddress(host);
}

// checked inside the socket's own lookup to defeat dns rebinding (a separate
// lookup-then-fetch would resolve twice). refuse if any address is blocked,
// since happy eyeballs may connect to any of them.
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
        signal,
        lookup: guardedLookup(isBlocked),
        // no pooled sockets, so every connection goes through guardedLookup
        agent: false,
      },
      resolve,
    );
    req.on("error", (err) => reject(toFetchError(err, signal, timeoutMs)));
    req.end();
  });
}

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
  // pipe() doesn't forward errors
  res.on("error", (err) => inflater.destroy(err));
  return res.pipe(inflater);
}

function blockedAddress(ip: string, hostname?: string): FetchSourceError {
  const subject = hostname ? `${hostname} resolves to ${ip}, which is` : `${ip} is`;
  return new FetchSourceError("blocked_address", `${subject} a private/internal address`, false);
}

function tooLarge(maxBytes: number): FetchSourceError {
  return new FetchSourceError("too_large", `Body is larger than ${maxBytes} bytes`, false);
}

function toFetchError(err: unknown, signal: AbortSignal, timeoutMs: number): FetchSourceError {
  if (err instanceof FetchSourceError) return err;
  if (signal.aborted) {
    return new FetchSourceError("timeout", `Fetch took longer than ${timeoutMs} ms`, true);
  }
  const code = (err as NodeJS.ErrnoException).code;
  const message = err instanceof Error ? err.message : String(err);
  if (code === "ENOTFOUND") return new FetchSourceError("network", message, false);
  return new FetchSourceError("network", message, true);
}
