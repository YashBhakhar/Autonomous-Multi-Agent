// pnpm verify:tokens <jobId>
// compares jobs.*_tokens, the llm_usage events and Langfuse generation usage
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import pg from "pg";
import { findJob, traceUrl, waitForObservations } from "./lib/langfuse.js";

const env = loadEnv(coreEnvSchema);
const job = await findJob(env.DATABASE_URL, process.argv[2]?.trim());

const client = new pg.Client({ connectionString: env.DATABASE_URL });
await client.connect();
const { rows: events } = await client.query<{ input: number; output: number }>(
  `SELECT (payload->>'inputTokens')::int AS input, (payload->>'outputTokens')::int AS output
   FROM job_events WHERE job_id = $1 AND type = 'llm_usage'`,
  [job.id],
);
await client.end();
if (events.length === 0) {
  console.error(
    "❌ This job has no llm_usage events: it ran before token tracking existed. Run a new job.",
  );
  process.exit(1);
}

const obs = await waitForObservations(
  job,
  (o) => o.filter((x) => x.type === "GENERATION").length >= events.length,
);
const generations = obs.filter((o) => o.type === "GENERATION");

const sum = (list: { input: number; output: number }[]) =>
  list.reduce((t, x) => ({ input: t.input + x.input, output: t.output + x.output }), {
    input: 0,
    output: 0,
  });
const rows = [
  {
    source: "jobs row (Postgres)",
    calls: "-",
    ...{ input: job.prompt_tokens, output: job.completion_tokens },
  },
  { source: "llm_usage events", calls: String(events.length), ...sum(events) },
  {
    source: "Langfuse generations",
    calls: String(generations.length),
    ...sum(
      generations.map((g) => ({
        input: g.usageDetails?.input ?? 0,
        output: g.usageDetails?.output ?? 0,
      })),
    ),
  },
];

console.log("");
console.table(
  rows.map((r) => ({ ...r, total: r.input + r.output })),
  ["source", "calls", "input", "output", "total"],
);
console.log(`Open in Langfuse: ${traceUrl(obs, job.id)}`);

const [db, ev, lf] = rows as [(typeof rows)[0], (typeof rows)[0], (typeof rows)[0]];
const same = (a: typeof db, b: typeof db) => a.input === b.input && a.output === b.output;
if (same(db, ev) && same(ev, lf) && events.length === generations.length) {
  console.log(`\n✅ All three agree: ${db.input + db.output} tokens`);
} else {
  console.log("\n❌ Mismatch (if Langfuse shows fewer calls, ingestion may be lagging: rerun)");
  process.exitCode = 1;
}
