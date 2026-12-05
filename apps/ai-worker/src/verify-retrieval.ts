/**
 * Phase 6.6: a small retrieval eval. Which settings find the answers?
 *
 *   pnpm eval:retrieval              # uses the cache; 0 API calls after the first run
 *   pnpm eval:retrieval -- --refresh # re-fetch the article (new text → new embeddings)
 *
 * 10 questions (src/eval/eval-set.ts), each with a verbatim ANSWER PHRASE;
 * a hit = a top-5 chunk contains it. Graded the same way for every setting:
 *   - chunk size:   200/25, 800/100, 1500/200
 *   - corpus:       all chunks | without References etc. | + tiny chunks merged
 *   - method:       vector | keyword (AND / OR) | hybrid RRF (AND / OR)
 * Plus: a distance cutoff for off-topic questions, and a cross-check that
 * this harness reproduces the production search (searchHybridWithEmbedding).
 *
 * Settings are evaluated IN MEMORY (nothing is written to the database):
 * vector search = exact cosine over the vectors; keyword search = the same
 * Postgres to_tsvector / tsquery as production, run over the chunk texts.
 *
 * QUOTA: embeddings are cached in apps/ai-worker/.eval-cache/ by
 * (model, task, title, text). The first run embeds every distinct chunk of
 * every setting + the questions: a few batch calls. Re-runs: 0 calls.
 *
 * Exits non-zero only if the HARNESS is broken (answer phrase not in the
 * article, or the cross-check fails), never because a score is low.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createEmbedder } from "@repo/ai-core";
import type { DocumentToEmbed, Embedder } from "@repo/ai-core";
import { loadEnv } from "@repo/config/env";
import { createDb, sources } from "@repo/db";
import { eq, sql } from "drizzle-orm";
import { workerEnvSchema } from "./env.js";
import { buildCorpus } from "./eval/corpus.js";
import type { CorpusSetting, EvalChunk } from "./eval/corpus.js";
import { EVAL_ARTICLE, EVAL_CONTROLS, EVAL_QUESTIONS } from "./eval/eval-set.js";
import { answerRank, normalise, score } from "./eval/metrics.js";
import type { ExtractedDocument } from "./ingest/index.js";
import { fetchSource } from "./ingest/index.js";
import { reciprocalRankFusion, searchHybridWithEmbedding, tsqueryFor } from "./retrieval/index.js";
import type { KeywordMode } from "./retrieval/index.js";

const K = 5; // hit@5, MRR@5
const CANDIDATES = 20; // per side before fusing, as in production (HYBRID_DEFAULTS)
const CACHE_DIR = new URL("../.eval-cache/", import.meta.url);

const SIZES = [
  [200, 25],
  [800, 100],
  [1500, 200],
] as const;
const CORPORA = [
  { name: "all chunks", skipBoilerplate: false, mergeTiny: false },
  { name: "no refs", skipBoilerplate: true, mergeTiny: false },
  { name: "no refs+merge", skipBoilerplate: true, mergeTiny: true },
] as const;
const SETTINGS: CorpusSetting[] = SIZES.flatMap(([chunkTokens, overlapTokens]) =>
  CORPORA.map((c) => ({
    label: `${chunkTokens}/${overlapTokens} ${c.name}`,
    chunkTokens,
    overlapTokens,
    skipBoilerplate: c.skipBoilerplate,
    mergeTiny: c.mergeTiny,
  })),
);
const METHODS = ["vector", "keyword AND", "keyword OR", "hybrid AND", "hybrid OR"] as const;
type Method = (typeof METHODS)[number];

const env = loadEnv(workerEnvSchema);
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 4 });
const embedder = countCalls(createEmbedder({ env }));
let harnessFailures = 0;

try {
  const doc = await loadDocument(process.argv.includes("--refresh"));
  checkAnswersExist(doc);

  // --- 1. chunk every setting, embed what isn't cached (one batch per 100) ---
  const corpora = SETTINGS.map((s) => ({ setting: s, chunks: buildCorpus(doc, s) }));
  const cache = await loadCache();
  const docKey = (c: EvalChunk) => key("doc", c.title ?? "", c.content);
  const qKey = (q: string) => key("query", "", q);
  const missingDocs = uniqueBy(
    corpora.flatMap((c) => c.chunks).filter((c) => !cache.has(docKey(c))),
    docKey,
  );
  const allQueries = [...EVAL_QUESTIONS.map((q) => q.question), ...EVAL_CONTROLS];
  const missingQueries = [...new Set(allQueries.filter((q) => !cache.has(qKey(q))))];
  if (missingDocs.length > 0) {
    const docs: DocumentToEmbed[] = missingDocs.map((c) => ({ text: c.content, title: c.title }));
    (await embedder.embedDocuments(docs)).forEach((v, i) => cache.set(docKey(missingDocs[i]!), v));
  }
  if (missingQueries.length > 0) {
    (await embedder.embedQueries(missingQueries)).forEach((v, i) =>
      cache.set(qKey(missingQueries[i]!), v),
    );
  }
  await saveCache(cache);
  const distinct = new Set(corpora.flatMap((c) => c.chunks.map(docKey))).size;
  console.log(
    `${doc.title}: ${SETTINGS.length} settings, ${distinct} distinct chunks, ` +
      `${EVAL_QUESTIONS.length} questions + ${EVAL_CONTROLS.length} controls`,
  );
  console.log(
    `Embedded now: ${missingDocs.length} chunks + ${missingQueries.length} queries ` +
      `in ${embedder.calls} Gemini call(s) (the rest from the cache)\n`,
  );

  // --- 2. rank every question, every setting, every method ---------------------
  type Row = {
    setting: CorpusSetting;
    chunks: EvalChunk[];
    ranks: Record<Method, Array<number | null>>;
    ctx: Record<Method, number>;
  };
  const rows: Row[] = [];
  for (const { setting, chunks } of corpora) {
    const vectors = chunks.map((c) => cache.get(docKey(c))!);
    const texts = chunks.map((c) => c.content);
    const ranks = Object.fromEntries(
      METHODS.map((m) => [m, [] as Array<number | null>]),
    ) as Row["ranks"];
    const ctx = Object.fromEntries(METHODS.map((m) => [m, 0])) as Row["ctx"];
    for (const q of EVAL_QUESTIONS) {
      const byVector = vectorOrder(vectors, cache.get(qKey(q.question))!).slice(0, CANDIDATES);
      const byAnd = await keywordOrder(texts, q.question, "all");
      const byOr = await keywordOrder(texts, q.question, "any");
      const lists: Record<Method, number[]> = {
        vector: byVector,
        "keyword AND": byAnd,
        "keyword OR": byOr,
        "hybrid AND": fuse(byVector, byAnd),
        "hybrid OR": fuse(byVector, byOr),
      };
      for (const m of METHODS) {
        const top = lists[m].slice(0, K).map((i) => chunks[i]!);
        ranks[m].push(
          answerRank(
            lists[m].map((i) => texts[i]!),
            q.answer,
          ),
        );
        ctx[m] += top.reduce((sum, c) => sum + c.tokenCount, 0) / EVAL_QUESTIONS.length;
      }
    }
    rows.push({ setting, chunks, ranks, ctx });
  }

  // --- 3. report --------------------------------------------------------------
  const cell = (r: Row, m: Method) => {
    const s = score(r.ranks[m], K);
    return `${pct(s.hitAtK)} ${s.mrr.toFixed(2)}`;
  };
  console.log(`A. Methods × chunk size, all chunks.  Cell = hit@${K}  MRR@${K}`);
  const base = rows.filter((r) => !r.setting.skipBoilerplate && !r.setting.mergeTiny);
  table(
    ["method", ...base.map((r) => `${r.setting.chunkTokens}/${r.setting.overlapTokens}`)],
    METHODS.map((m) => [m, ...base.map((r) => cell(r, m))]),
  );
  console.log(
    `   avg tokens sent to the LLM (top ${K}, hybrid OR): ` +
      base
        .map(
          (r) =>
            `${r.setting.chunkTokens}/${r.setting.overlapTokens} → ${Math.round(r.ctx["hybrid OR"])}`,
        )
        .join(", "),
  );

  console.log(`\nB. Corpus variants.  Cell = hit@${K}  MRR@${K}`);
  table(
    ["setting", "chunks", "vector", "hybrid AND", "hybrid OR", "ctx tok"],
    rows.map((r) => [
      r.setting.label,
      String(r.chunks.length),
      cell(r, "vector"),
      cell(r, "hybrid AND"),
      cell(r, "hybrid OR"),
      String(Math.round(r.ctx["hybrid OR"])),
    ]),
  );

  console.log(
    `\nC. Per question at 800/100 no refs: rank of the answer (— = not in top ${CANDIDATES})`,
  );
  const focus = rows.find((r) => r.setting.label === "800/100 no refs")!;
  table(
    ["question", "kind", ...METHODS],
    EVAL_QUESTIONS.map((q, i) => [
      q.id,
      q.kind,
      ...METHODS.map((m) => (focus.ranks[m][i] === null ? "—" : `#${focus.ranks[m][i]}`)),
    ]),
  );

  cutoffAnalysis(
    focus.chunks.map((c) => cache.get(docKey(c))!),
    focus.chunks,
    cache,
    qKey,
  );
  await crossCheck(doc, cache, qKey);
} finally {
  await pool.end();
}
console.log(
  harnessFailures === 0 ? "\nEval complete." : `\n${harnessFailures} harness check(s) FAILED`,
);
process.exit(harnessFailures === 0 ? 0 : 1);

// --- search, in memory -------------------------------------------------------

/** Chunk indexes, nearest first. Unit vectors: cosine similarity = dot product. */
function vectorOrder(vectors: number[][], query: number[]): number[] {
  return vectors
    .map((v, i) => ({ i, sim: dot(v, query) }))
    .sort((a, b) => b.sim - a.sim || a.i - b.i)
    .map((x) => x.i);
}

/** The same tsvector/tsquery as production, over the setting's chunk texts. */
async function keywordOrder(texts: string[], query: string, mode: KeywordMode): Promise<number[]> {
  const result = await db.execute(sql`
    SELECT (t.ord - 1)::int AS i
    FROM json_array_elements_text(${JSON.stringify(texts)}::json) WITH ORDINALITY AS t(c, ord)
    CROSS JOIN (SELECT ${tsqueryFor(query, mode)} AS q) AS tq
    WHERE to_tsvector('english', t.c) @@ tq.q
    ORDER BY ts_rank_cd(to_tsvector('english', t.c), tq.q) DESC, t.ord
    LIMIT ${CANDIDATES}`);
  return result.rows.map((r) => Number(r.i));
}

function fuse(a: number[], b: number[]): number[] {
  return reciprocalRankFusion([a, b], (i) => i).map((f) => f.item);
}

// --- C. distance cutoff ----------------------------------------------------------

function cutoffAnalysis(
  vectors: number[][],
  chunks: EvalChunk[],
  cache: Map<string, number[]>,
  qKey: (q: string) => string,
) {
  console.log('\nD. Distance cutoff (vector, 800/100 no refs): can we say "no good match"?');
  const best = (q: string) => 1 - Math.max(...vectors.map((v) => dot(v, cache.get(qKey(q))!)));
  const answerDistance = (q: (typeof EVAL_QUESTIONS)[number]) => {
    const needle = normalise(q.answer);
    const sims = chunks.map((c, i) =>
      normalise(c.content).includes(needle)
        ? dot(vectors[i]!, cache.get(qKey(q.question))!)
        : -Infinity,
    );
    return 1 - Math.max(...sims);
  };
  const onTopic = EVAL_QUESTIONS.map((q) => ({
    id: q.id,
    best: best(q.question),
    answer: answerDistance(q),
  }));
  const off = EVAL_CONTROLS.map((q) => ({ q, best: best(q) }));
  const worstAnswer = Math.max(...onTopic.map((x) => x.answer));
  const closestControl = Math.min(...off.map((x) => x.best));
  console.log(
    `   answer chunk distance, 10 questions: ${Math.min(...onTopic.map((x) => x.answer)).toFixed(3)}–${worstAnswer.toFixed(3)}` +
      ` (worst: ${onTopic.find((x) => x.answer === worstAnswer)!.id})`,
  );
  console.log(
    `   best distance, off-topic controls:   ${off.map((x) => x.best.toFixed(3)).join(", ")}`,
  );
  if (worstAnswer < closestControl) {
    const cut = (worstAnswer + closestControl) / 2;
    console.log(
      `   separable here: a cutoff of ~${cut.toFixed(2)} keeps every answer and drops every control` +
        ` (margin ${(closestControl - worstAnswer).toFixed(3)}: tiny sample, don't ship it as is)`,
    );
  } else {
    console.log(
      "   NOT separable: some answer chunk is farther than an off-topic question's best hit",
    );
  }
}

// --- E. the harness must reproduce production --------------------------------------

async function crossCheck(
  doc: ExtractedDocument,
  cache: Map<string, number[]>,
  qKey: (q: string) => string,
) {
  console.log(
    "\nE. Cross-check: harness 800/100 no refs (= what ingest stores), hybrid AND = production searchHybridWithEmbedding?",
  );
  const [stored] = await db
    .select({ id: sources.id })
    .from(sources)
    .where(eq(sources.contentHash, doc.contentHash));
  if (!stored) {
    console.log("   skipped: this article version isn't stored (run pnpm verify:ingest)");
    return;
  }
  const chunks = buildCorpus(
    doc,
    SETTINGS.find((s) => s.label === "800/100 no refs")!,
  );
  const vectors = chunks.map((c) => cache.get(key("doc", c.title ?? "", c.content))!);
  let same = 0;
  for (const q of EVAL_QUESTIONS) {
    const v = cache.get(qKey(q.question))!;
    const mine = fuse(
      vectorOrder(vectors, v).slice(0, CANDIDATES),
      await keywordOrder(
        chunks.map((c) => c.content),
        q.question,
        "all",
      ),
    )
      .slice(0, K)
      .map((i) => chunks[i]!.index);
    const prod = (
      await searchHybridWithEmbedding(db, q.question, v, embedder.model, {
        k: K,
        sourceIds: [stored.id],
      })
    ).map((h) => h.chunkIndex);
    if (mine.join() === prod.join()) same++;
    else
      console.log(
        `   differs for ${q.id}: harness ${mine.join(",")} vs production ${prod.join(",")}`,
      );
  }
  const ok = same === EVAL_QUESTIONS.length;
  if (!ok) harnessFailures++;
  console.log(
    `   ${ok ? "ok  " : "FAIL"} same top ${K} for ${same}/${EVAL_QUESTIONS.length} questions`,
  );
}

// --- setup and cache -----------------------------------------------------------

async function loadDocument(refresh: boolean): Promise<ExtractedDocument> {
  const file = new URL("article.json", CACHE_DIR);
  if (!refresh) {
    try {
      return JSON.parse(await readFile(file, "utf8")) as ExtractedDocument;
    } catch {
      // not cached yet
    }
  }
  const doc = await fetchSource(EVAL_ARTICLE);
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(file, JSON.stringify(doc));
  return doc;
}

/** The answer phrases were written from the article: each must still be in it. */
function checkAnswersExist(doc: ExtractedDocument) {
  const text = normalise(doc.text);
  for (const q of EVAL_QUESTIONS) {
    if (!text.includes(normalise(q.answer))) {
      harnessFailures++;
      console.log(`FAIL answer phrase for "${q.id}" is not in the article (did it change?)`);
    }
  }
  if (harnessFailures > 0) throw new Error("eval set doesn't match the article");
}

/** Cache key: the model and everything that changes the vector. */
function key(task: "doc" | "query", title: string, text: string): string {
  return createHash("sha256")
    .update([embedder.model, task, title, text].join("\u0000"))
    .digest("hex");
}

async function loadCache(): Promise<Map<string, number[]>> {
  try {
    const raw = JSON.parse(await readFile(new URL("embeddings.json", CACHE_DIR), "utf8")) as Record<
      string,
      number[]
    >;
    return new Map(Object.entries(raw));
  } catch {
    return new Map();
  }
}

async function saveCache(cache: Map<string, number[]>) {
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(new URL("embeddings.json", CACHE_DIR), JSON.stringify(Object.fromEntries(cache)));
}

// --- small helpers ----------------------------------------------------------------

function countCalls(inner: Embedder): Embedder & { calls: number } {
  const wrapped = {
    model: inner.model,
    calls: 0,
    embedDocuments: (docs: DocumentToEmbed[]) => {
      wrapped.calls += Math.ceil(docs.length / 100);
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

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

function uniqueBy<T>(items: T[], by: (t: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const item of items) if (!seen.has(by(item))) seen.set(by(item), item);
  return [...seen.values()];
}

function pct(x: number) {
  return `${Math.round(x * 100)}%`.padStart(4);
}

function table(head: string[], body: string[][]) {
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)));
  const line = (cells: string[]) => "   " + cells.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  console.log(line(head));
  console.log("   " + widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of body) console.log(line(row));
}
