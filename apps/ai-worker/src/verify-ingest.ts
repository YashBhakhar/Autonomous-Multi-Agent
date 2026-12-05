/**
 * Phase 6.3 "Done when": ingesting the same URL twice doesn't add new chunks.
 *
 *   pnpm verify:ingest                      # default article
 *   pnpm verify:ingest <article-url>        # your own
 *   pnpm verify:ingest <url> --fresh        # delete that page's source first, re-embed it
 *
 * 1. RACE (no API call): two ingests of the same synthetic document at the
 *    same moment, with a fake embedder. Exactly one may create it.
 * 2. REAL: ingest the URL twice with Gemini. The 2nd run must make no
 *    embedding call and add no chunk. Then checks the stored rows.
 *
 * Costs ONE Gemini batchEmbedContents call per 100 chunks, and only when the
 * page isn't stored yet (0 calls on a re-run). The real source is KEPT:
 * Phase 6.4 searches it. The synthetic one from step 1 is deleted.
 */
import { createHash } from "node:crypto";
import { createEmbedder } from "@repo/ai-core";
import type { Embedder } from "@repo/ai-core";
import { loadEnv } from "@repo/config/env";
import { chunks, createDb, sources } from "@repo/db";
import { count, eq, sql } from "drizzle-orm";
import { workerEnvSchema } from "./env.js";
import { fetchSource, ingestDocument, ingestUrl } from "./ingest/index.js";
import type { IngestResult } from "./ingest/index.js";

const DEFAULT_ARTICLE = "https://en.wikipedia.org/wiki/Retrieval-augmented_generation";
const args = process.argv.slice(2).filter((a) => a !== "--");
const fresh = args.includes("--fresh");
const url = args.find((a) => !a.startsWith("--")) ?? DEFAULT_ARTICLE;

const env = loadEnv(workerEnvSchema);
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 4 });

let failures = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${msg}`);
};
const totalChunks = async () => (await db.select({ n: count() }).from(chunks))[0]!.n;

try {
  await raceCheck();
  await realCheck();
} finally {
  await pool.end();
}
console.log(failures === 0 ? "\nPASS: Phase 6.3" : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);

// --- 1. two ingests of the same content at once ----------------------------------

async function raceCheck() {
  console.log("1. Race: the same document ingested twice AT ONCE (fake embedder, no API call)");
  const text = `## Race\n\nSynthetic document for verify:ingest, ${new Date().toISOString()}.`;
  const doc = {
    url: "https://example.com/verify-ingest-race",
    title: "verify:ingest race",
    byline: null,
    siteName: null,
    text,
    contentHash: createHash("sha256").update(text).digest("hex"),
  };
  // Slow on purpose: both runs pass the "already stored?" check before
  // either one inserts, so only the UNIQUE index can stop a duplicate.
  const slowFake: Embedder = {
    model: "fake",
    embedDocuments: async (docs) => {
      await new Promise((r) => setTimeout(r, 300));
      return docs.map(() => [1, ...new Array<number>(767).fill(0)]);
    },
    embedQuery: () => Promise.reject(new Error("not used")),
    embedQueries: () => Promise.reject(new Error("not used")),
  };
  try {
    const results = await Promise.all([
      ingestDocument(db, slowFake, doc),
      ingestDocument(db, slowFake, doc),
    ]);
    const statuses = results.map((r) => r.status).sort();
    check(
      statuses.join() === "already_ingested,created",
      `one created, one already_ingested (got ${statuses.join(", ")})`,
    );
    check(results[0]!.sourceId === results[1]!.sourceId, "both report the same source id");
    const [row] = await db
      .select({ n: count() })
      .from(chunks)
      .where(eq(chunks.sourceId, results[0]!.sourceId));
    check(row!.n === 1, `the chunk was stored once (${row!.n} row)`);
  } finally {
    await db.delete(sources).where(eq(sources.contentHash, doc.contentHash)); // chunks cascade
  }
}

// --- 2. the real thing, twice --------------------------------------------------

async function realCheck() {
  console.log(`\n2. Real: ${url}, ingested twice with Gemini`);
  if (fresh) {
    const doc = await fetchSource(url);
    const deleted = await db
      .delete(sources)
      .where(eq(sources.contentHash, doc.contentHash))
      .returning({ id: sources.id });
    console.log(`  --fresh: deleted ${deleted.length} stored copy of this page`);
  }

  const gemini = countingEmbedder(createEmbedder({ env }));
  const before = await totalChunks();

  const first = await timed(() => ingestUrl(db, gemini, url));
  const callsAfterFirst = gemini.calls;
  report("run 1", first.result, first.ms, callsAfterFirst);
  const afterFirst = await totalChunks();

  const second = await timed(() => ingestUrl(db, gemini, url));
  report("run 2", second.result, second.ms, gemini.calls - callsAfterFirst);
  const afterSecond = await totalChunks();

  console.log(`  chunks table: ${before} → ${afterFirst} after run 1 → ${afterSecond} after run 2`);
  check(second.result.status === "already_ingested", "run 2 is already_ingested");
  check(second.result.sourceId === first.result.sourceId, "run 2 returns the same source id");
  check(gemini.calls === callsAfterFirst, "run 2 made NO embedding call");
  check(afterSecond === afterFirst, "run 2 added no chunks");
  if (first.result.status === "created") {
    check(afterFirst - before === first.result.chunkCount, "run 1 added exactly its chunks");
  }
  await checkRows(first.result.sourceId, first.result.chunkCount);
}

/** What actually landed in Postgres for this source. */
async function checkRows(sourceId: string, expected: number) {
  const [stats] = await db
    .select({
      n: count(),
      minIndex: sql<number>`min(${chunks.chunkIndex})`,
      maxIndex: sql<number>`max(${chunks.chunkIndex})`,
      badDims: sql<number>`count(*) filter (where vector_dims(${chunks.embedding}) <> 768)::int`,
      notUnit: sql<number>`count(*) filter (where abs(vector_norm(${chunks.embedding}) - 1) > 1e-3)::int`,
      noTsv: sql<number>`count(*) filter (where ${chunks.tsv} is null)::int`,
      withHeadings: sql<number>`count(*) filter (where cardinality(${chunks.headingPath}) > 0)::int`,
      models: sql<string[]>`array_agg(distinct ${chunks.embeddingModel})`,
      tokens: sql<number>`sum(${chunks.tokenCount})::int`,
    })
    .from(chunks)
    .where(eq(chunks.sourceId, sourceId));
  const s = stats!;
  console.log(
    `  stored: ${s.n} chunks, index ${s.minIndex}..${s.maxIndex}, ~${s.tokens} tokens, ` +
      `model ${s.models.join(",")}, ${s.withHeadings} with a heading path`,
  );
  check(s.n === expected && s.n > 0, `${expected} chunk rows stored`);
  check(s.minIndex === 0 && s.maxIndex === s.n - 1, "chunk_index runs 0..n-1 with no gap");
  check(s.badDims === 0, "every vector has 768 dimensions");
  check(s.notUnit === 0, "every vector is unit length");
  check(s.noTsv === 0, "every chunk has a tsv (keyword search, 6.5)");

  const [sample] = await db
    .select({
      i: chunks.chunkIndex,
      path: chunks.headingPath,
      head: sql<string>`left(${chunks.content}, 120)`,
      v: sql<string>`subvector(${chunks.embedding}, 1, 4)::text`,
    })
    .from(chunks)
    .where(sql`${chunks.sourceId} = ${sourceId} and cardinality(${chunks.headingPath}) > 0`)
    .orderBy(chunks.chunkIndex)
    .limit(1);
  if (sample) {
    console.log(
      `  sample #${sample.i} ${JSON.stringify(sample.path)}: "${sample.head.replace(/\s+/g, " ")}…"`,
    );
    console.log(`         embedding starts ${sample.v}…`);
  }
}

// --- helpers -------------------------------------------------------------------

function countingEmbedder(inner: Embedder): Embedder & { calls: number } {
  const wrapped = {
    model: inner.model,
    calls: 0,
    embedDocuments: async (docs: Parameters<Embedder["embedDocuments"]>[0]) => {
      wrapped.calls += Math.ceil(docs.length / 100); // = HTTP requests made (batches of 100)
      return inner.embedDocuments(docs);
    },
    embedQuery: (text: string) => {
      wrapped.calls++;
      return inner.embedQuery(text);
    },
    embedQueries: (texts: string[]) => {
      wrapped.calls += Math.ceil(texts.length / 100);
      return inner.embedQueries(texts);
    },
  };
  return wrapped;
}

async function timed<T>(fn: () => Promise<T>) {
  const start = performance.now();
  const result = await fn();
  return { result, ms: Math.round(performance.now() - start) };
}

function report(label: string, r: IngestResult, ms: number, calls: number) {
  console.log(
    `  ${label}: ${r.status.padEnd(16)} source ${r.sourceId}  ${r.chunkCount} chunks  ` +
      `${calls} embedding call(s)  ${ms} ms`,
  );
}
