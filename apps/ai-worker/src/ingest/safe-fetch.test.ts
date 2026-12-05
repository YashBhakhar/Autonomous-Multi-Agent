import type * as Dns from "node:dns";
import type { LookupAddress } from "node:dns";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isBlockedAddress } from "./address-policy.js";
import { FetchSourceError } from "./errors.js";
import type { FetchSourceErrorCode } from "./errors.js";
import { safeFetch } from "./safe-fetch.js";
import type { SafeFetchOptions } from "./safe-fetch.js";

/** Expects `promise` to reject with a FetchSourceError of this code. */
async function expectCode(promise: Promise<unknown>, code: FetchSourceErrorCode) {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(FetchSourceError);
  expect((err as FetchSourceError).code).toBe(code);
  return err as FetchSourceError;
}

/*
 * Fake DNS answers for a few made-up names (".test" is reserved for testing,
 * RFC 2606): real DNS can't be made to return "no such name" or "one public
 * and one private address" on demand, and must not be relied on in a unit
 * test. Every other name ("localhost") still goes to the real lookup.
 */
const fakeDns = vi.hoisted(() => new Map<string, LookupAddress[] | "ENOTFOUND">());
vi.mock("node:dns", async (importOriginal) => {
  const dns = await importOriginal<typeof Dns>();
  const lookup = ((hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const fake = fakeDns.get(hostname);
    if (!fake) return (dns.lookup as (...args: unknown[]) => void)(hostname, options, callback);
    if (fake === "ENOTFOUND") {
      const err = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
        code: "ENOTFOUND",
      });
      return process.nextTick(callback, err);
    }
    process.nextTick(callback, null, fake);
  }) as typeof dns.lookup;
  return { ...dns, lookup };
});
fakeDns.set("no-such-host.test", "ENOTFOUND");
// DNS rebinding's cousin: one harmless answer next to an internal one. The
// socket may pick either (Happy Eyeballs), so ANY blocked address refuses all.
fakeDns.set("mixed.test", [
  { address: "93.184.215.14", family: 4 },
  { address: "10.0.0.7", family: 4 },
]);

// --- With the REAL policy: nothing ever connects ----------------------------------

describe("safeFetch with the default policy", () => {
  it.each([
    "file:///etc/passwd",
    "ftp://example.com/x",
    "gopher://example.com/",
    "data:text/html,hi",
  ])("rejects the protocol of %s", async (url) => {
    await expectCode(safeFetch(url), "blocked_protocol");
  });

  it.each([
    "http://169.254.169.254/latest/meta-data/", // AWS/GCP/Azure metadata
    "http://127.0.0.1:5433/", // our own Postgres
    "http://[::1]:6379/", // IPv6 loopback, Redis
    "http://2130706433/", // 127.0.0.1 written as a decimal number
    "http://0x7f.1/", // 127.0.0.1 in hex shorthand
    "http://[::ffff:127.0.0.1]/", // IPv4-mapped IPv6
    "http://10.0.0.1/",
    "http://192.168.1.1/",
  ])("rejects the IP literal in %s", async (url) => {
    const err = await expectCode(safeFetch(url), "blocked_address");
    expect(err.retryable).toBe(false);
  });

  it("rejects a HOSTNAME that resolves to loopback (checked at DNS-lookup time)", async () => {
    // "localhost" is not an IP literal, so this goes through guardedLookup.
    const err = await expectCode(safeFetch("http://localhost:5432/"), "blocked_address");
    expect(err.message).toMatch(/localhost resolves to/);
  });

  it("rejects a hostname if ANY of its addresses is private, before connecting", async () => {
    const err = await expectCode(safeFetch("http://mixed.test/"), "blocked_address");
    expect(err.message).toMatch(/mixed\.test resolves to 10\.0\.0\.7/);
  });

  it("marks a name that doesn't exist as permanent (retrying won't create it)", async () => {
    const err = await expectCode(safeFetch("http://no-such-host.test/"), "network");
    expect(err.retryable).toBe(false);
  });

  it("rejects garbage", async () => {
    await expectCode(safeFetch("not a url"), "invalid_url");
  });
});

// --- Against a local test server ------------------------------------------------
// The server listens on 127.0.0.1, which the real policy (rightly) blocks.
// So these tests use a policy that allows EXACTLY 127.0.0.1 and nothing else
// private: a redirect to 127.0.0.2 or "localhost" (which may also give ::1)
// must still be refused.

const allowTestServer = (ip: string) => ip !== "127.0.0.1" && isBlockedAddress(ip);

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const routes = new Map<string, Handler>();
let server: Server;
let base: string;

const html = "<html><head><title>T</title></head><body><p>Hello</p></body></html>";

beforeAll(async () => {
  server = createServer((req, res) => {
    const handler = routes.get(req.url ?? "");
    if (handler) return handler(req, res);
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  routes.set("/ok", (_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
  });
  routes.set("/plain", (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" }).end("just text");
  });
  // /hop/N redirects to /hop/N-1 ... /hop/0 = the page.
  for (let n = 0; n <= 5; n++) {
    routes.set(`/hop/${n}`, (_req, res) => {
      if (n === 0) return res.writeHead(200, { "content-type": "text/html" }).end(html);
      res.writeHead(302, { location: `/hop/${n - 1}` }).end(); // relative Location
    });
  }
  routes.set("/to-metadata", (_req, res) => {
    res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }).end();
  });
  routes.set("/to-other-loopback", (_req, res) => {
    res.writeHead(301, { location: `http://127.0.0.2:${new URL(base).port}/ok` }).end();
  });
  routes.set("/to-localhost", (_req, res) => {
    res.writeHead(307, { location: `http://localhost:${new URL(base).port}/ok` }).end();
  });
  routes.set("/to-file", (_req, res) => {
    res.writeHead(302, { location: "file:///etc/passwd" }).end();
  });
  routes.set("/json", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  routes.set("/pdf", (_req, res) => {
    res.writeHead(200, { "content-type": "application/pdf" }).end("%PDF");
  });
  routes.set("/big-declared", (_req, res) => {
    res
      .writeHead(200, { "content-type": "text/plain", "content-length": "2000" })
      .end("x".repeat(2000));
  });
  routes.set("/big-chunked", (_req, res) => {
    // No Content-Length: the size is only known by counting.
    res.writeHead(200, { "content-type": "text/plain" });
    for (let i = 0; i < 20; i++) res.write("x".repeat(100));
    res.end();
  });
  routes.set("/gzip", (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
    res.end(gzipSync("compressed hello"));
  });
  routes.set("/gzip-bomb", (_req, res) => {
    // ~2 KB on the wire, 2 MB once decompressed.
    const bomb = gzipSync(Buffer.alloc(2 * 1024 * 1024, "a"));
    res.writeHead(200, {
      "content-type": "text/plain",
      "content-encoding": "gzip",
      "content-length": String(bomb.length),
    });
    res.end(bomb);
  });
  routes.set("/hang", () => {
    /* never answers */
  });
  routes.set("/slow-body", (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("first part..."); // ...and the rest never comes
  });
  routes.set("/503", (_req, res) => res.writeHead(503).end());
  routes.set("/redirect-no-location", (_req, res) => res.writeHead(302).end());
  routes.set("/redirect-garbage", (_req, res) => {
    res.writeHead(302, { location: "http://[not-an-ip" }).end();
  });
  routes.set("/no-content-type", (_req, res) => res.writeHead(200).end("what am I?"));
  routes.set("/deflate", (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "content-encoding": "deflate" });
    res.end(deflateSync("deflated hello"));
  });
  routes.set("/br", (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "content-encoding": "br" });
    res.end(brotliCompressSync("brotli hello"));
  });
  routes.set("/zstd", (_req, res) => {
    // An encoding we don't decode: refuse it, never hand on unreadable bytes.
    res.writeHead(200, { "content-type": "text/plain", "content-encoding": "zstd" });
    res.end("(pretend zstd bytes)");
  });
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const opts = (extra: SafeFetchOptions = {}): SafeFetchOptions => ({
  isBlocked: allowTestServer,
  ...extra,
});

describe("safeFetch against a local server", () => {
  it("fetches an HTML page", async () => {
    const page = await safeFetch(`${base}/ok`, opts());
    expect(page.status).toBe(200);
    expect(page.mediaType).toBe("text/html");
    expect(page.charset).toBe("utf-8");
    expect(page.body.toString()).toBe(html);
    expect(page.redirects).toEqual([]);
  });

  it("fetches text/plain", async () => {
    const page = await safeFetch(`${base}/plain`, opts());
    expect(page.mediaType).toBe("text/plain");
    expect(page.body.toString()).toBe("just text");
  });

  it("follows up to 3 redirects and reports every hop", async () => {
    const page = await safeFetch(`${base}/hop/3`, opts());
    expect(page.finalUrl).toBe(`${base}/hop/0`);
    expect(page.redirects).toEqual([`${base}/hop/2`, `${base}/hop/1`, `${base}/hop/0`]);
  });

  it("refuses a 4th redirect", async () => {
    await expectCode(safeFetch(`${base}/hop/4`, opts()), "too_many_redirects");
  });

  it.each([
    ["/to-metadata", "blocked_address"],
    ["/to-other-loopback", "blocked_address"],
    ["/to-localhost", "blocked_address"], // hostname: caught by the DNS-lookup check
    ["/to-file", "blocked_protocol"],
  ] as const)("checks every hop: %s → %s", async (path, code) => {
    await expectCode(safeFetch(`${base}${path}`, opts()), code);
  });

  it.each(["/json", "/pdf"])("refuses the content type of %s", async (path) => {
    await expectCode(safeFetch(`${base}${path}`, opts()), "unsupported_content_type");
  });

  it("refuses a body whose Content-Length is over the cap", async () => {
    await expectCode(safeFetch(`${base}/big-declared`, opts({ maxBytes: 1000 })), "too_large");
  });

  it("refuses a body over the cap even without Content-Length", async () => {
    await expectCode(safeFetch(`${base}/big-chunked`, opts({ maxBytes: 1000 })), "too_large");
  });

  it("decompresses gzip", async () => {
    const page = await safeFetch(`${base}/gzip`, opts());
    expect(page.body.toString()).toBe("compressed hello");
  });

  it("counts DECOMPRESSED bytes, so a gzip bomb is refused", async () => {
    await expectCode(safeFetch(`${base}/gzip-bomb`, opts({ maxBytes: 100_000 })), "too_large");
  });

  it("times out (retryable) when the server never answers", async () => {
    const err = await expectCode(safeFetch(`${base}/hang`, opts({ timeoutMs: 200 })), "timeout");
    expect(err.retryable).toBe(true);
  });

  it("times out when the body stalls halfway", async () => {
    await expectCode(safeFetch(`${base}/slow-body`, opts({ timeoutMs: 200 })), "timeout");
  });

  it("marks 404 as permanent and 503 as retryable", async () => {
    const notFound = await expectCode(safeFetch(`${base}/missing`, opts()), "http_status");
    expect([notFound.status, notFound.retryable]).toEqual([404, false]);
    const unavailable = await expectCode(safeFetch(`${base}/503`, opts()), "http_status");
    expect([unavailable.status, unavailable.retryable]).toEqual([503, true]);
  });

  // --- Added in 10.1: the branches the coverage report showed untested ---

  it.each(["/redirect-no-location", "/redirect-garbage"])(
    "refuses a broken redirect: %s",
    async (path) => {
      const err = await expectCode(safeFetch(`${base}${path}`, opts()), "bad_redirect");
      expect(err.retryable).toBe(false);
    },
  );

  it("refuses a response with no Content-Type", async () => {
    const err = await expectCode(
      safeFetch(`${base}/no-content-type`, opts()),
      "unsupported_content_type",
    );
    expect(err.message).toMatch(/\(none\)/);
  });

  it.each([
    ["/deflate", "deflated hello"],
    ["/br", "brotli hello"],
  ])("decompresses %s", async (path, text) => {
    const page = await safeFetch(`${base}${path}`, opts());
    expect(page.body.toString()).toBe(text);
  });

  it("refuses a Content-Encoding it can't decode", async () => {
    const err = await expectCode(safeFetch(`${base}/zstd`, opts()), "unsupported_content_type");
    expect(err.message).toMatch(/Content-Encoding zstd/);
  });

  it("marks connection refused as retryable (the server may come back)", async () => {
    // A port that was free a moment ago: nothing listens there now.
    const spare = createServer();
    await new Promise<void>((resolve) => spare.listen(0, "127.0.0.1", resolve));
    const { port } = spare.address() as AddressInfo;
    await new Promise<void>((resolve) => spare.close(() => resolve()));

    const err = await expectCode(safeFetch(`http://127.0.0.1:${port}/`, opts()), "network");
    expect(err.retryable).toBe(true);
  });
});
