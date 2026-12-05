/**
 * Phase 6.2 check + experiment: chunks one real article at 3 sizes, checks
 * the invariants on real text, and prints a comparison. Exits non-zero on
 * any violated invariant.
 *
 *   pnpm verify:chunks                 # default article
 *   pnpm verify:chunks <article-url>   # your own
 *
 * One fetch (needs internet). No database, queue or LLM.
 */
import { chunkText, fetchSource } from "./ingest/index.js";
import type { TextChunk } from "./ingest/index.js";

const DEFAULT_ARTICLE = "https://en.wikipedia.org/wiki/Retrieval-augmented_generation";
const url = process.argv.slice(2).find((a) => a !== "--") ?? DEFAULT_ARTICLE;

/** [chunkTokens, overlapTokens]: small, the blueprint default, large. Overlap ≈ 12 %. */
const CONFIGS = [
  [200, 25],
  [800, 100],
  [1500, 200],
] as const;

let failures = 0;
const fail = (msg: string) => {
  failures++;
  console.log(`  FAIL ${msg}`);
};

const doc = await fetchSource(url);
// Distinct heading paths = how many sections the chunker saw (code-fence aware).
const headings = new Set(chunkText(doc.text).map((c) => c.headingPath.join(" > "))).size;
console.log(`${doc.title ?? url}`);
console.log(
  `${doc.text.length} chars ≈ ${Math.ceil(doc.text.length / 4)} tokens, ${headings} sections\n`,
);

const rows: string[][] = [];
for (const [size, overlap] of CONFIGS) {
  const chunks = chunkText(doc.text, { chunkTokens: size, overlapTokens: overlap });
  checkInvariants(chunks, size, overlap);
  const tokens = chunks.map((c) => c.tokenCount);
  const overlaps = pairs(chunks)
    .filter(([a, b]) => same(a.headingPath, b.headingPath))
    .map(([a, b]) => Math.ceil(sharedLength(a.content, b.content) / 4));
  rows.push([
    `${size}/${overlap}`,
    String(chunks.length),
    String(Math.round(avg(tokens))),
    `${Math.min(...tokens)}–${Math.max(...tokens)}`,
    String(tokens.filter((t) => t < size / 4).length),
    `${pct(chunks.filter((c) => /[.!?:)"'\]]$/.test(c.content)).length, chunks.length)}`,
    overlaps.length ? String(Math.round(avg(overlaps))) : "–",
  ]);
}

printTable(
  ["size/overlap", "chunks", "avg tok", "min–max", "tiny <25%", "clean end", "avg overlap"],
  rows,
);

// What one chunk looks like at the default size, with its metadata.
const sample = chunkText(doc.text).find((c) => c.headingPath.length > 0 && c.tokenCount > 150);
if (sample) {
  console.log(`\nSample chunk at 800/100: #${sample.index}, ${sample.tokenCount} tokens`);
  console.log(`  headingPath ${JSON.stringify(sample.headingPath)}`);
  console.log(`  | ${sample.content.slice(0, 400).replace(/\n/g, "\n  | ")}…`);
}

console.log(failures === 0 ? "\nPASS: Phase 6.2 invariants hold" : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);

// --- helpers -------------------------------------------------------------------

/** The same invariants as the unit tests, on a real document. */
function checkInvariants(chunks: TextChunk[], size: number, overlap: number) {
  const label = `${size}/${overlap}`;
  if (chunks.length === 0) fail(`${label}: no chunks`);
  let cursor = -1;
  chunks.forEach((c, i) => {
    if (c.index !== i) fail(`${label}: chunk ${i} has index ${c.index}`);
    if (!c.content.trim()) fail(`${label}: chunk ${i} is empty`);
    if (c.tokenCount > size) fail(`${label}: chunk ${i} has ${c.tokenCount} > ${size} tokens`);
    // ORDER: every chunk is a verbatim slice of the document, starting after the previous one.
    const at = doc.text.indexOf(c.content, cursor + 1);
    if (at === -1) fail(`${label}: chunk ${i} is not in order (or not verbatim)`);
    else cursor = at;
  });
  // OVERLAP: within a section, the next chunk starts with the end of this one.
  for (const [a, b] of pairs(chunks)) {
    if (!same(a.headingPath, b.headingPath)) continue;
    const shared = sharedLength(a.content, b.content);
    if (shared === 0) fail(`${label}: chunks ${a.index}→${b.index} have no overlap`);
    if (Math.ceil(shared / 4) > overlap + 5) {
      fail(`${label}: chunks ${a.index}→${b.index} overlap ${Math.ceil(shared / 4)} > ${overlap}`);
    }
  }
}

/** Length of the longest end of `a` that `b` starts with (0 if none). */
function sharedLength(a: string, b: string): number {
  const probe = b.slice(0, 30);
  for (let at = a.indexOf(probe); at !== -1; at = a.indexOf(probe, at + 1)) {
    if (b.startsWith(a.slice(at))) return a.length - at;
  }
  return 0;
}

function pairs<T>(items: T[]): Array<[T, T]> {
  return items.slice(1).map((item, i) => [items[i]!, item]);
}
function same(a: string[], b: string[]) {
  return a.join("\u0000") === b.join("\u0000");
}
function avg(ns: number[]) {
  return ns.reduce((s, n) => s + n, 0) / Math.max(1, ns.length);
}
function pct(part: number, whole: number) {
  return `${Math.round((100 * part) / Math.max(1, whole))}%`;
}
function printTable(head: string[], body: string[][]) {
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  console.log(line(head));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of body) console.log(line(row));
}
