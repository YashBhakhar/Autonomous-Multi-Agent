/**
 * Phase 6.1 check: the SSRF guard blocks internal targets, and a real article
 * is fetched and extracted cleanly. Exits non-zero on any failure.
 *
 *   pnpm verify:fetch                 # default article
 *   pnpm verify:fetch <article-url>   # your own
 *
 * Needs internet for the article. Touches no database, queue or LLM.
 */
import { FetchSourceError, fetchSource } from "./ingest/index.js";
import type { FetchSourceErrorCode } from "./ingest/index.js";

const DEFAULT_ARTICLE = "https://owasp.org/www-community/attacks/Server_Side_Request_Forgery";
const articleUrl = process.argv.slice(2).find((a) => a !== "--") ?? DEFAULT_ARTICLE;

const MUST_BE_REJECTED: Array<[url: string, code: FetchSourceErrorCode, why: string]> = [
  ["http://localhost:5432", "blocked_address", "hostname → loopback (a local Postgres)"],
  ["http://169.254.169.254/latest/meta-data/", "blocked_address", "cloud metadata endpoint"],
  ["http://127.0.0.1:6379", "blocked_address", "loopback IP (Redis)"],
  ["http://[::1]:4000/jobs", "blocked_address", "IPv6 loopback (our gateway)"],
  ["http://2130706433/", "blocked_address", "127.0.0.1 written as a number"],
  ["http://192.168.1.1/", "blocked_address", "home router"],
  ["file:///C:/Windows/win.ini", "blocked_protocol", "local file"],
];

let failures = 0;
const fail = (msg: string) => {
  failures++;
  console.log(`  FAIL ${msg}`);
};

console.log("1) Internal targets must be rejected\n");
for (const [url, expected, why] of MUST_BE_REJECTED) {
  try {
    await fetchSource(url);
    fail(`${url} was FETCHED (${why})`);
  } catch (err) {
    if (err instanceof FetchSourceError && err.code === expected) {
      console.log(`  ok   ${url.padEnd(42)} ${err.code}: ${err.message}`);
    } else {
      fail(`${url}: expected ${expected}, got ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

console.log(`\n2) A normal article must be extracted\n   ${articleUrl}\n`);
try {
  const started = Date.now();
  const doc = await fetchSource(articleUrl);
  const words = doc.text.split(/\s+/).length;
  const headings = doc.text.split("\n").filter((l) => /^#{1,6} /.test(l));
  console.log(`  title        ${doc.title ?? "(none)"}`);
  console.log(`  final url    ${doc.url}`);
  console.log(`  redirects    ${doc.redirects.length ? doc.redirects.join(" → ") : "none"}`);
  console.log(
    `  size         ${doc.text.length} chars, ${words} words, ${headings.length} headings`,
  );
  console.log(`  content_hash ${doc.contentHash}`);
  console.log(`  took         ${Date.now() - started} ms`);
  console.log(`\n  --- first 600 chars ---\n${indent(doc.text.slice(0, 600))}\n  ---`);
  if (words < 100) fail(`only ${words} words: extraction looks wrong`);
  if (/<script|<\/?div|function\s*\(/i.test(doc.text)) fail("markup or script code in the text");
  if (!/^[0-9a-f]{64}$/.test(doc.contentHash)) fail("content_hash is not a sha256 hex digest");

  // Same page, fetched again: same text → same hash. (Informational: a page
  // with a live timestamp or rotating content legitimately changes.)
  const again = await fetchSource(articleUrl);
  const stable = again.contentHash === doc.contentHash;
  console.log(
    `\n  re-fetch hash ${stable ? "identical (dedupe in 6.3 will work)" : "DIFFERENT (page has dynamic content)"}`,
  );
} catch (err) {
  fail(`article: ${err instanceof Error ? err.message : String(err)}`);
}

console.log(failures === 0 ? "\nPASS: Phase 6.1 checks passed" : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `  | ${l}`)
    .join("\n");
}
