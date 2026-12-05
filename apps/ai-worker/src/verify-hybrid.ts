// pnpm verify:hybrid (run pnpm verify:ingest first)
import { createEmbedder } from "@repo/ai-core";
import { loadEnv } from "@repo/config/env";
import { createDb, sources } from "@repo/db";
import { eq } from "drizzle-orm";
import { workerEnvSchema } from "./env.js";
import {
  searchByEmbedding,
  searchByKeyword,
  searchHybridWithEmbedding,
} from "./retrieval/index.js";
import type { ChunkHit } from "./retrieval/index.js";

const ARTICLE = "https://en.wikipedia.org/wiki/Retrieval-augmented_generation";
const TOP = 3;
const DEPTH = 20;

const RARE: Array<{ q: string; expect: string }> = [
  { q: "SPLADE", expect: "Improvements > Encoder" },
  { q: "ICT", expect: "Improvements > Retriever-centric methods" },
  { q: "Retro", expect: "Improvements > Language model" },
];
const PARAPHRASED: Array<{ q: string; expect: string }> = [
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

const env = loadEnv(workerEnvSchema);
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 4 });
const embedder = createEmbedder({ env });

let failures = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${msg}`);
};
const section = (h: ChunkHit) => h.headingPath.join(" > ") || "(intro)";
const rankOf = (hits: ChunkHit[], expect: string) => {
  const i = hits.findIndex((h) => section(h) === expect);
  return i === -1 ? null : i + 1;
};
const show = (r: number | null) => (r === null ? `>${DEPTH}` : `#${r}`);

try {
  const [source] = await db
    .select({ id: sources.id })
    .from(sources)
    .where(eq(sources.url, ARTICLE));
  if (!source) {
    console.error(`${ARTICLE} is not stored. Run \`pnpm verify:ingest\` first.`);
    process.exit(1);
  }

  const all = [...RARE, ...PARAPHRASED];
  const vectors = await embedder.embedQueries(all.map((x) => x.q));
  console.log(`Embedded ${vectors.length} queries in 1 Gemini call.\n`);

  const results = await Promise.all(
    all.map(async ({ q, expect }, i) => {
      const [vec, kw, hybrid] = await Promise.all([
        searchByEmbedding(db, vectors[i]!, embedder.model, { k: DEPTH }),
        searchByKeyword(db, q, { k: DEPTH }),
        searchHybridWithEmbedding(db, q, vectors[i]!, embedder.model, { k: DEPTH }),
      ]);
      return {
        q,
        expect,
        vector: rankOf(vec, expect),
        keyword: rankOf(kw, expect),
        keywordMatches: kw.length,
        hybrid: rankOf(hybrid, expect),
        hybridTop: hybrid.slice(0, TOP),
      };
    }),
  );

  console.log(`Rank of the expected section (lower is better; >${DEPTH} = not found)\n`);
  console.log("  vector  keyword (matches)  hybrid   query");
  for (const r of results) {
    const kw = `${show(r.keyword)} (${r.keywordMatches})`;
    console.log(
      `  ${show(r.vector).padEnd(7)} ${kw.padEnd(18)} ${show(r.hybrid).padEnd(8)} ${r.q.slice(0, 70)}`,
    );
  }

  console.log(
    "\nRare exact terms: hybrid must rank the expected section higher than vectors alone",
  );
  const rare = results.slice(0, RARE.length);
  for (const r of rare) {
    check(
      r.hybrid !== null && (r.vector === null || r.hybrid <= r.vector),
      `"${r.q}": hybrid ${show(r.hybrid)} vs vector ${show(r.vector)} (never worse)`,
    );
  }
  const improved = rare.filter((r) => r.hybrid !== null && (r.vector ?? Infinity) > r.hybrid);
  check(
    improved.length > 0,
    `strictly better for ${improved.length}/${rare.length}: ${improved.map((r) => `"${r.q}"`).join(", ") || "none"}`,
  );
  check(
    rare.every((r) => r.hybrid !== null && r.hybrid <= TOP),
    `every rare term's section is in the hybrid top ${TOP}`,
  );

  console.log(`\nParaphrased questions: hybrid keeps the expected section in the top ${TOP}`);
  for (const r of results.slice(RARE.length)) {
    check(r.hybrid !== null && r.hybrid <= TOP, `${show(r.hybrid)}  ${r.q.slice(0, 60)}…`);
  }
  const noKeyword = results.slice(RARE.length).filter((r) => r.keywordMatches === 0).length;
  console.log(
    `  (${noKeyword}/${PARAPHRASED.length} full questions match NO chunk by keyword: ` +
      "websearch_to_tsquery ANDs every word, so there hybrid = vector order)",
  );

  const ex = rare[0]!;
  console.log(`\nHybrid top ${TOP} for "${ex.q}":`);
  const top = await searchHybridWithEmbedding(db, ex.q, vectors[0]!, embedder.model, { k: TOP });
  const part = (r: number | null) => (r === null ? "—  " : `#${r}`.padEnd(3));
  for (const h of top) {
    console.log(
      `   score ${h.score.toFixed(4)} = vector ${part(h.vectorRank)} + keyword ${part(h.keywordRank)}   ` +
        `#${h.chunkIndex} ${section(h)}`,
    );
  }
} finally {
  await pool.end();
}
console.log(failures === 0 ? "\nPASS: hybrid search" : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
