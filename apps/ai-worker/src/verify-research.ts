/**
 * Phase 7.2 "Done when": the Researcher's notes are schema-valid and every
 * fact cites a real chunk id.
 *
 *   pnpm verify:research                          # default question, whole corpus
 *   pnpm verify:research "<question>"             # your question, whole corpus
 *   pnpm verify:research "<question>" <url>       # ingest the page, search only it
 *
 * Runs the Researcher as a graph (START → researcher → END) for real: 2 Groq calls
 * (plan + notes, +1 per repair) and 1 Gemini embedding call for the queries,
 * plus the page's embeddings the first time a URL is ingested.
 * Writes nothing but that ingestion. Exits non-zero on any failed check.
 *
 * "Real chunk id" is checked twice, independently of the model:
 *  1. it is one of the chunks the Researcher was shown (ResearcherOutputSchema);
 *  2. a row with that id exists in `chunks` right now (a fresh SQL query).
 */
import { createEmbedder, getChatModel } from "@repo/ai-core";
import type { LlmUsage } from "@repo/ai-core";
import { loadEnv } from "@repo/config/env";
import { chunks, createDb } from "@repo/db";
import { ResearcherOutputSchema } from "@repo/shared-types";
import { count, inArray } from "drizzle-orm";
import { createResearcher, researchToolsFor } from "./agents/researcher.js";
import { workerEnvSchema } from "./env.js";
import { buildResearcherOnlyGraph } from "./graph/research-graph.js";
import { createSummariser } from "./steps/summarise.js";

const DEFAULT_QUERY =
  "How does retrieval-augmented generation reduce hallucinations, and what are its limits?";
const args = process.argv.slice(2).filter((a) => a !== "--");
const query = args[0] ?? DEFAULT_QUERY;
const url = args[1];

const env = loadEnv(workerEnvSchema);
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 4 });
const model = getChatModel({}, env);
const embedder = createEmbedder({ env });

let failures = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${msg}`);
};

const usage: LlmUsage[] = [];
const researcher = createResearcher({
  model,
  summarise: createSummariser(model, { timeoutMs: env.LLM_TIMEOUT_MS }),
  tools: researchToolsFor(db, embedder),
  timeoutMs: env.LLM_TIMEOUT_MS,
  onUsage: async (u) => void usage.push(u),
});

try {
  const [{ total } = { total: 0 }] = await db.select({ total: count() }).from(chunks);
  console.log(`Corpus: ${total} chunks. Query: "${query}"${url ? `\nURL: ${url}` : ""}\n`);

  const started = Date.now();
  const state = await buildResearcherOnlyGraph(researcher).invoke({ query, url });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);

  const { plan, sourceId, evidence = [], notes } = state;
  const sectionOf = new Map(
    evidence.map((e) => [e.chunkId, e.headingPath.join(" > ") || "(intro)"]),
  );
  console.log(`Plan: ${plan?.topic}`);
  plan?.keyQuestions.forEach((q) => console.log(`  ? ${q}`));
  console.log(`\nEvidence shown to the model (${evidence.length}, best first):`);
  evidence.forEach((e) =>
    console.log(`  #${e.chunkId}  ${e.tokenCount} tok  ${e.title} > ${sectionOf.get(e.chunkId)}`),
  );
  console.log(`\nNotes: ${notes?.facts.length ?? 0} fact(s)`);
  notes?.facts.forEach((f) =>
    console.log(`  [#${f.chunkId} ${sectionOf.get(f.chunkId)}] ${f.claim}`),
  );
  if (notes?.gaps.length) console.log(`Gaps:\n${notes.gaps.map((g) => `  - ${g}`).join("\n")}`);
  const tokens = usage.reduce((sum, u) => sum + u.inputTokens + u.outputTokens, 0);
  console.log(`\n${usage.length} LLM call(s), ${tokens} tokens, ${seconds}s\n`);

  // --- Checks ---
  const parsed = ResearcherOutputSchema.safeParse({ plan, sourceId, evidence, notes });
  check(
    parsed.success,
    "output matches ResearcherOutputSchema (incl. every fact cites a chunk in evidence)",
  );
  if (!parsed.success) console.log(parsed.error.issues);

  const facts = notes?.facts ?? [];
  check(facts.length > 0, `at least one fact (${facts.length})`);

  const cited = [...new Set(facts.map((f) => f.chunkId))];
  const rows = cited.length
    ? await db.select({ id: chunks.id }).from(chunks).where(inArray(chunks.id, cited))
    : [];
  const missing = cited.filter((id) => !rows.some((r) => r.id === id));
  check(
    missing.length === 0,
    `every cited chunk exists in the chunks table (${cited.length} distinct` +
      (missing.length ? `, missing: ${missing.join(", ")})` : ")"),
  );

  if (url) {
    check(
      evidence.every((e) => e.sourceId === sourceId),
      `evidence comes only from the ingested page (source ${sourceId})`,
    );
  }
} finally {
  await pool.end();
}

console.log(failures === 0 ? "\nOK" : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
