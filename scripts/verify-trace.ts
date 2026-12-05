/**
 * Phase 5.3 "Done when": a job appears in Langfuse as ONE trace, with nested
 * LLM calls, prompts, latency and tokens. Asks the Langfuse API (not the UI),
 * prints the observation tree, and checks the shape.
 *
 *   pnpm verify:trace <jobId>   (copy the id from the job page URL)
 *
 * Exits with code 1 if the trace is missing or not shaped as expected.
 */
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import {
  type Observation,
  findJob,
  traceIdOf,
  traceUrl,
  waitForObservations,
} from "./lib/langfuse.js";

const env = loadEnv(coreEnvSchema);
const job = await findJob(env.DATABASE_URL, process.argv[2]?.trim());
console.log(`Trace id: ${traceIdOf(job.id)}`);

const obs = await waitForObservations(job, (o) => o.length > 0);
if (obs.length === 0) {
  const ageMin = (Date.now() - job.created_at.getTime()) / 60_000;
  console.error("❌ No observations for this trace after 60 s.");
  console.error(
    ageMin > 30
      ? "   This job is old: it probably ran before tracing was set up. Run a new job and pass its id."
      : "   Was the worker that ran it started AFTER the LANGFUSE_* keys were added to .env?",
  );
  process.exit(1);
}

// --- Print the tree ---------------------------------------------------------
obs.sort((a, b) => a.startTime.localeCompare(b.startTime));
const ids = new Set(obs.map((o) => o.id));
const latency = (o: Observation) =>
  o.latency !== null ? `${Math.round(o.latency * 1000)} ms` : "open";

function print(parentId: string | null, depth: number): void {
  // Roots: no parent, or a parent that isn't in this trace (the job span's
  // "remote" parent, see EXTERNAL_PARENT_SPAN_ID in ai-core/tracing.ts).
  const children = obs.filter((o) =>
    parentId === null
      ? !o.parentObservationId || !ids.has(o.parentObservationId)
      : o.parentObservationId === parentId,
  );
  for (const o of children) {
    const u = o.usageDetails;
    const extra =
      o.type === "GENERATION"
        ? `  model=${o.model ?? "?"} tokens in=${u?.input ?? "?"} out=${u?.output ?? "?"}`
        : "";
    const level = o.level === "ERROR" ? "  ❗ERROR" : "";
    console.log(
      `${"   ".repeat(depth)}└─ ${o.type} ${o.name ?? "(unnamed)"}  ${latency(o)}${extra}${level}`,
    );
    print(o.id, depth + 1);
  }
}
console.log(`\nTrace with ${obs.length} observations:`);
print(null, 0);

// --- Check the shape ----------------------------------------------------------
const byId = new Map(obs.map((o) => [o.id, o]));
const generations = obs.filter((o) => o.type === "GENERATION");
const nested = generations.filter((g) => {
  const step = g.parentObservationId ? byId.get(g.parentObservationId) : undefined;
  const root = step?.parentObservationId ? byId.get(step.parentObservationId) : undefined;
  return step?.name === "researcher" && root?.name === "research-job";
});
const problems = [
  generations.length === 0 && "no GENERATION (LLM call) in the trace",
  generations.length > 0 &&
    nested.length === 0 &&
    "LLM call is not nested under research-job → researcher",
  nested.length > 0 && !nested.some((g) => g.input) && "LLM call has no prompt (input)",
  nested.length > 0 &&
    !nested.some((g) => (g.usageDetails?.input ?? 0) > 0) &&
    "LLM call has no token counts",
  nested.length > 0 && !nested.some((g) => g.latency !== null) && "LLM call has no latency",
].filter(Boolean);

console.log(`\nOpen in Langfuse: ${traceUrl(obs, job.id)}`);
if (problems.length) {
  console.log(`\n❌ ${problems.join("\n❌ ")}`);
  process.exitCode = 1;
} else {
  console.log("\n✅ One trace for the job, with a nested LLM call, prompt, latency and tokens");
}
