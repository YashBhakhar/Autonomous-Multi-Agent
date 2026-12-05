/**
 * Phase 8.3 "Done when": choose the semantic-cache threshold FROM DATA.
 *
 *   pnpm eval:cache            (1 batched Gemini call the first time, then 0)
 *   pnpm eval:cache --refresh  (re-embed, e.g. after changing the model)
 *
 * For every labelled pair (scripts/lib/cache-eval-pairs.ts) it computes the
 * cosine similarity the gateway would see (same model, RETRIEVAL_QUERY), then
 * sweeps the threshold and counts, for each value:
 *  - correct hits: "same" pairs that would hit (recall: tokens saved);
 *  - FALSE hits: "different" pairs that would hit (a wrong report served),
 *    AFTER both guards (numbers, names), exactly like the gateway.
 * The recommendation is the LOWEST threshold with zero false hits AND a
 * margin of at least 0.01 above the closest "different" pair: the most hits
 * we can get without serving a wrong answer on this set, with some room for
 * the pairs it doesn't contain.
 *
 * Embeddings are cached in scripts/.eval-cache/ (keyed by model + text), so
 * re-running after editing labels or the guard costs no API call.
 */
import { aiEnvShape, createEmbedder } from "@repo/ai-core";
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import { SEMANTIC_CACHE_DEFAULT_THRESHOLD, semanticGuard } from "@repo/shared-types";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { CACHE_EVAL_PAIRS } from "./lib/cache-eval-pairs.js";

const env = loadEnv(coreEnvSchema.extend(aiEnvShape));
const embedder = createEmbedder({ env });
const CACHE_DIR = new URL(".eval-cache/", import.meta.url);
const CACHE_FILE = new URL(`semantic-cache-${embedder.model}.json`, CACHE_DIR);

// --- Embeddings (cached) -----------------------------------------------------
const cache: Record<string, number[]> =
  existsSync(CACHE_FILE) && !process.argv.includes("--refresh")
    ? (JSON.parse(readFileSync(CACHE_FILE, "utf8")) as Record<string, number[]>)
    : {};
const texts = [...new Set(CACHE_EVAL_PAIRS.flatMap((p) => [p.a, p.b]))];
const missing = texts.filter((t) => !cache[t]);
if (missing.length > 0) {
  // embedQueries = RETRIEVAL_QUERY, exactly what the gateway's lookup uses.
  const vectors = await embedder.embedQueries(missing);
  missing.forEach((t, i) => (cache[t] = vectors[i]!));
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(CACHE_FILE, JSON.stringify(cache));
}
console.log(
  `${CACHE_EVAL_PAIRS.length} labelled pairs, ${texts.length} texts, ${embedder.model} ` +
    `(${missing.length > 0 ? `embedded ${missing.length} in 1 call` : "all from cache, 0 API calls"})\n`,
);

// Vectors are unit length (the embedder normalises), so cosine = dot product.
const dot = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * y[i]!, 0);
const scored = CACHE_EVAL_PAIRS.map((p) => ({
  ...p,
  similarity: dot(cache[p.a]!, cache[p.b]!),
  // What the gateway checks after the threshold: null = no guard blocks it.
  guard: semanticGuard(p.a, p.b),
})).sort((x, y) => y.similarity - x.similarity);

// --- Every pair, closest first ------------------------------------------------
console.log("sim    label  blocked by  category    pair");
for (const s of scored) {
  console.log(
    `${s.similarity.toFixed(3)}  ${s.same ? "same " : "DIFF "}  ${(s.guard ?? "-").padEnd(10)}  ${s.category.padEnd(10)}  ${s.a}  |  ${s.b}`,
  );
}

// --- Distribution per label (what the guards let through) --------------------
const bucket = (v: number) => Math.min(19, Math.max(0, Math.floor((v - 0.6) / 0.02)));
const histogram = (values: number[]) => {
  const counts = new Array<number>(20).fill(0);
  for (const v of values) counts[bucket(v)]!++;
  return counts;
};
const same = scored.filter((s) => s.same);
const diffPastGuards = scored.filter((s) => !s.same && s.guard === null);
const blocked = scored.filter((s) => !s.same && s.guard !== null);
const hs = histogram(same.map((s) => s.similarity));
const hd = histogram(diffPastGuards.map((s) => s.similarity));
console.log("\nDistribution (#: same question, x: different question that passes both guards)");
for (let i = 19; i >= 0; i--) {
  if (hs[i] === 0 && hd[i] === 0) continue;
  const lo = (0.6 + i * 0.02).toFixed(2);
  console.log(
    `  ${lo}–${(0.62 + i * 0.02).toFixed(2)}  ${"#".repeat(hs[i]!)}${"x".repeat(hd[i]!)}`,
  );
}
console.log(
  `  + ${blocked.length} different pair(s) blocked by a guard whatever their similarity: ` +
    blocked.map((b) => `${b.similarity.toFixed(3)} (${b.guard})`).join(", "),
);
const sameBlocked = same.filter((s) => s.guard !== null);
if (sameBlocked.length > 0) {
  console.log(
    `  ! ${sameBlocked.length} same-question pair(s) blocked by a guard (a false miss, the safe kind): ` +
      sameBlocked.map((b) => `${b.similarity.toFixed(3)} (${b.guard}: "${b.b}")`).join(", "),
  );
}

// --- Threshold sweep -----------------------------------------------------------
console.log("\nthreshold  correct hits  false hits");
const rows = [];
for (let t = 0.8; t <= 0.991; t += 0.01) {
  const threshold = Number(t.toFixed(2));
  const hits = same.filter((s) => s.similarity >= threshold && s.guard === null).length;
  const falseHits = diffPastGuards.filter((s) => s.similarity >= threshold);
  rows.push({ threshold, hits, falseHits });
  console.log(
    `  ${threshold.toFixed(2)}     ${String(hits).padStart(2)}/${same.length}         ${falseHits.length}` +
      (falseHits.length ? `  (${falseHits.map((f) => `${f.category}: ${f.b}`).join("; ")})` : ""),
  );
}

// --- Recommendation ---------------------------------------------------------------
// Zero false hits on 46 pairs is not proof, so ask for a MARGIN too: the
// threshold must sit at least MIN_MARGIN above the closest "different" pair.
const MIN_MARGIN = 0.01;
const highestDiff = Math.max(...diffPastGuards.map((s) => s.similarity));
const closest = diffPastGuards[0];
const pick = rows.find((r) => r.falseHits.length === 0 && r.threshold - highestDiff >= MIN_MARGIN);
const current = rows.find((r) => r.threshold === SEMANTIC_CACHE_DEFAULT_THRESHOLD);
console.log(
  `\nClosest "different" pair past both guards: ${highestDiff.toFixed(3)} ` +
    `(${closest?.category}: "${closest?.a}" vs "${closest?.b}")`,
);
if (pick) {
  console.log(
    `Recommended: ${pick.threshold.toFixed(2)} = the lowest threshold with 0 false hits and a margin ≥ ${MIN_MARGIN} ` +
      `→ ${pick.hits}/${same.length} correct hits (margin ${(pick.threshold - highestDiff).toFixed(3)})`,
  );
}
if (current) {
  console.log(
    `Current default ${SEMANTIC_CACHE_DEFAULT_THRESHOLD}: ${current.hits}/${same.length} correct hits, ${current.falseHits.length} false hits`,
  );
}
