/**
 * Phase 6.4 "Done when": a question about the article returns its relevant
 * paragraphs in the top 3.
 *
 *   pnpm verify:search
 *
 * Needs the Wikipedia RAG article stored first (`pnpm verify:ingest`).
 * Costs ONE Gemini call: all questions are embedded in one batch.
 *
 * Each question is PARAPHRASED (few words shared with its answer), so a hit
 * shows the search matched meaning, not keywords. The right answer is the
 * section (heading path) that holds it, chosen by reading the article.
 */
import { createEmbedder } from "@repo/ai-core";
import { loadEnv } from "@repo/config/env";
import { createDb, sources } from "@repo/db";
import { eq, sql } from "drizzle-orm";
import { workerEnvSchema } from "./env.js";
import { searchByEmbedding } from "./retrieval/index.js";
import type { VectorHit } from "./retrieval/index.js";

const ARTICLE = "https://en.wikipedia.org/wiki/Retrieval-augmented_generation";
const TOP = 3;

const QUESTIONS: Array<{ q: string; expect: string }> = [
  {
    q: "What happened when a big tech company showed off its chatbot and it got an astronomy fact wrong?",
    expect: "RAG and LLM limitations",
  },
  {
    q: "How should long documents be cut into smaller pieces before indexing?",
    expect: "Improvements > Chunking",
  },
  {
    q: "Can old-fashioned keyword lookup be combined with meaning-based lookup?",
    expect: "Improvements > Hybrid search",
  },
  {
    q: "Does grounding a model in retrieved sources fully stop it from making things up?",
    expect: "Challenges",
  },
  {
    q: "Could someone plant misleading documents to manipulate the answers?",
    expect: "Challenges > RAG poisoning",
  },
];
/** Off-topic control: search ALWAYS returns k rows, even for nonsense. */
const CONTROL = "What is a good recipe for banana bread?";

const env = loadEnv(workerEnvSchema);
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 2 });
const embedder = createEmbedder({ env });

let failures = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${msg}`);
};
const section = (h: VectorHit) => h.headingPath.join(" > ") || "(intro)";

try {
  const [source] = await db
    .select({ id: sources.id })
    .from(sources)
    .where(eq(sources.url, ARTICLE));
  if (!source) {
    console.error(`${ARTICLE} is not stored. Run \`pnpm verify:ingest\` first.`);
    process.exit(1);
  }

  // ONE API call for every question + the control.
  const vectors = await embedder.embedQueries([...QUESTIONS.map((x) => x.q), CONTROL]);
  console.log(`Embedded ${vectors.length} questions in 1 Gemini call.\n`);

  const bestDistances: number[] = [];
  for (const [i, { q, expect }] of QUESTIONS.entries()) {
    const hits = await searchByEmbedding(db, vectors[i]!, embedder.model, { k: TOP });
    const rank = hits.findIndex((h) => section(h) === expect) + 1;
    bestDistances.push(hits[0]!.distance);
    console.log(`Q${i + 1} ${q}`);
    hits.forEach((h, r) =>
      console.log(
        `   ${r + 1}. ${h.distance.toFixed(3)}  #${String(h.chunkIndex).padEnd(2)} ${section(h)}` +
          `${section(h) === expect ? "   ← expected" : ""}`,
      ),
    );
    check(rank > 0, `"${expect}" in the top ${TOP}${rank ? ` (rank ${rank})` : ""}`);
  }

  console.log(`\nControl (off-topic): ${CONTROL}`);
  const control = await searchByEmbedding(db, vectors.at(-1)!, embedder.model, { k: TOP });
  control.forEach((h, r) =>
    console.log(`   ${r + 1}. ${h.distance.toFixed(3)}  #${h.chunkIndex} ${section(h)}`),
  );
  check(control.length === TOP, `still returns ${TOP} hits: vector search never says "no match"`);
  check(
    control[0]!.distance > Math.max(...bestDistances),
    `but its best distance (${control[0]!.distance.toFixed(3)}) is worse than every real ` +
      `question's best (max ${Math.max(...bestDistances).toFixed(3)})`,
  );

  console.log("\nFilters and the index (no API call: reuses Q1's vector)");
  const all = await searchByEmbedding(db, vectors[0]!, embedder.model, { k: TOP });
  const mine = await searchByEmbedding(db, vectors[0]!, embedder.model, {
    k: TOP,
    sourceIds: [source.id],
  });
  const other = await searchByEmbedding(db, vectors[0]!, embedder.model, {
    k: TOP,
    sourceIds: ["00000000-0000-0000-0000-000000000000"],
  });
  check(ids(mine) === ids(all), "filtering to this source gives the same top 3");
  check(other.length === 0, "filtering to an unknown source gives 0 hits");
  const wrongModel = await searchByEmbedding(db, vectors[0]!, "some-other-model", { k: TOP });
  check(wrongModel.length === 0, "vectors from another model are never compared");
  await compareWithIndex(vectors[0]!, all);
} finally {
  await pool.end();
}
console.log(failures === 0 ? "\nPASS: Phase 6.4" : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);

/**
 * With 15 rows Postgres reads them all (a seq scan is cheaper than an index
 * for a tiny table), so the answer is EXACT. HNSW is APPROXIMATE: it can
 * miss a true neighbour in exchange for speed. Force the index once and
 * show it gives the same answer here.
 */
async function compareWithIndex(vector: number[], exact: VectorHit[]) {
  const literal = JSON.stringify(vector);
  const query = sql`SELECT id FROM chunks WHERE embedding_model = ${embedder.model}
    ORDER BY embedding <=> ${literal}::vector LIMIT ${TOP}`;
  const plan = async (forceIndex: boolean) =>
    db.transaction(async (tx) => {
      if (forceIndex) await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const explain = await tx.execute(sql`EXPLAIN ${query}`);
      const rows = await tx.execute(query);
      const text = explain.rows.map((r) => String(Object.values(r)[0])).join("\n");
      const node = /Index Scan using \w+|Seq Scan on \w+/.exec(text)?.[0] ?? "?";
      return { node, ids: rows.rows.map((r) => Number(r.id)).join(",") };
    });
  const normal = await plan(false);
  const forced = await plan(true);
  console.log(`   planner's choice: ${normal.node}  →  ids ${normal.ids}`);
  console.log(`   index forced:     ${forced.node}  →  ids ${forced.ids}`);
  check(forced.node.includes("chunks_embedding_hnsw_idx"), "the HNSW index CAN serve this query");
  check(forced.ids === exact.map((h) => h.chunkId).join(","), "and gives the exact top 3 here");
}

function ids(hits: VectorHit[]) {
  return hits.map((h) => h.chunkId).join(",");
}
