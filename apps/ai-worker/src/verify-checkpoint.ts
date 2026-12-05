/**
 * Phase 7.6 "Done when": killing the worker during the Analyst step and
 * restarting it skips the Researcher. Run with `pnpm verify:checkpoint`
 * from the repo root (`-- --keep-job` keeps the job to look at in the browser).
 *
 *  1. Queues a REAL job (no URL: it searches the whole corpus) on a SCRATCH
 *     queue, and starts worker 1 as a CHILD PROCESS
 *     (verify-checkpoint-worker.ts).
 *  2. The moment `analyst` step_started appears, HARD-KILLS worker 1
 *     (TerminateProcess on Windows, SIGKILL elsewhere): no cleanup code runs,
 *     like a crash or an OOM kill.
 *  3. Reads what LangGraph saved for the job's thread: the next node must
 *     be the analyst, with the researcher's notes already in the state.
 *  4. Starts worker 2. BullMQ notices the dead worker's job (its lock
 *     expires: the "stalled" check) and hands it to worker 2, whose processor
 *     resumes from the saved state.
 *  5. Checks the event log, and deletes everything it created.
 *
 * Costs one real job (~5–8 Groq calls, ~15–25k tokens, plus the killed
 * analyst call) and 1 Gemini embedding call. Takes ~2–5 min: up to ~90 s of
 * it is BullMQ waiting for the dead worker's lock to expire.
 * Exits 1 on any failure.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { loadEnv } from "@repo/config/env";
import { createDb, jobEvents, jobs } from "@repo/db";
import { RESEARCH_JOB, RESEARCH_JOB_OPTIONS } from "@repo/shared-types";
import type { ResearchJobData } from "@repo/shared-types";
import { Queue } from "bullmq";
import { asc, eq } from "drizzle-orm";
import { Redis } from "ioredis";
import { CHECKPOINT_SCHEMA, createCheckpointer } from "./checkpointer.js";
import { workerEnvSchema } from "./env.js";
import { buildResearchGraph } from "./graph/research-graph.js";
import type { ResearchStateType } from "./graph/research-state.js";

const keepJob = process.argv.includes("--keep-job");
const env = loadEnv(workerEnvSchema);
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 2 });
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const queueName = `research-checkpoint-${Date.now()}`;
const queue = new Queue<ResearchJobData>(queueName, { connection: redis });
const checkpointer = await createCheckpointer(pool);

// Only to READ the saved state: getState() needs the graph's shape (its
// nodes and edges), not working nodes.
const unused = () => Promise.reject(new Error("not run"));
const shape = buildResearchGraph(
  { researcher: unused, analyst: unused, critic: unused },
  { checkpointer },
);

let failures = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${msg}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clock = () => new Date().toTimeString().slice(0, 8);

/** Starts a worker child process; its output is shown with a prefix and kept. */
function startWorker(label: string) {
  const script = fileURLToPath(new URL("./verify-checkpoint-worker.ts", import.meta.url));
  // node itself (not pnpm or a shell), so kill() hits the worker process.
  const child = spawn(process.execPath, ["--import", "tsx", script, queueName], {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env, // this process was started with the .env loaded
  });
  const lines: string[] = [];
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => {
      lines.push(line);
      console.log(`    [${label} ${clock()}] ${line}`);
    });
  }
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  return { child, lines, exited };
}

function alive(child: ChildProcess) {
  return child.exitCode === null && child.signalCode === null;
}

type Row = { id: number; type: string; payload: Record<string, unknown> };
async function eventsOf(jobId: string): Promise<Row[]> {
  return db
    .select({ id: jobEvents.id, type: jobEvents.type, payload: jobEvents.payload })
    .from(jobEvents)
    .where(eq(jobEvents.jobId, jobId))
    .orderBy(asc(jobEvents.id));
}
const isStep = (e: Row, type: string, step: string, iteration = 1) =>
  e.type === type && e.payload.step === step && (Number(e.payload.iteration) || 1) === iteration;

let jobId: string | undefined;
let worker1: ReturnType<typeof startWorker> | undefined;
let worker2: ReturnType<typeof startWorker> | undefined;

try {
  // --- 1. A real job, and worker 1 -------------------------------------------
  const [row] = await db
    .insert(jobs)
    .values({
      query:
        "[checkpoint-test] What is retrieval-augmented generation, and what are its main limitations?",
    })
    .returning({ id: jobs.id });
  jobId = row!.id;
  const config = { configurable: { thread_id: jobId } };
  console.log(`🧪 job ${jobId} on scratch queue "${queueName}"\n`);
  await queue.add(RESEARCH_JOB, { jobId }, { ...RESEARCH_JOB_OPTIONS, jobId });
  worker1 = startWorker("worker 1");

  // --- 2. Kill it as soon as the analyst starts ------------------------------
  let deadline = Date.now() + 5 * 60_000;
  for (;;) {
    const events = await eventsOf(jobId);
    if (events.some((e) => isStep(e, "step_started", "analyst"))) break;
    if (events.some((e) => e.type === "failed"))
      throw new Error("the job failed before the analyst");
    if (!alive(worker1.child)) throw new Error("worker 1 exited on its own");
    if (Date.now() > deadline) throw new Error("the analyst didn't start within 5 minutes");
    await sleep(100);
  }
  worker1.child.kill("SIGKILL");
  await worker1.exited;
  const atKill = await eventsOf(jobId);
  const lastIdAtKill = atKill.at(-1)?.id ?? 0;
  console.log(`\n💥 ${clock()} killed worker 1 (pid ${worker1.child.pid}) during the analyst\n`);

  // --- 3. What did LangGraph save? -------------------------------------------
  const saved = await shape.getState(config);
  const state = saved.values as Partial<ResearchStateType>;
  console.log(`LangGraph's saved state for thread ${jobId.slice(0, 8)}…:`);
  console.log(`  next node:      ${JSON.stringify(saved.next)}`);
  console.log(`  notes:          ${state.notes?.facts.length ?? 0} facts`);
  console.log(`  report (draft): ${state.report ? "yes" : "none yet"}`);
  const [{ n: savedRows } = { n: 0 }] = (
    await pool.query<{ n: number }>(
      `select count(*)::int n from ${CHECKPOINT_SCHEMA}.checkpoints where thread_id = $1`,
      [jobId],
    )
  ).rows;
  console.log(`  rows in ${CHECKPOINT_SCHEMA}.checkpoints: ${savedRows}\n`);

  // --- 4. Worker 2 takes over --------------------------------------------------
  console.log("Starting worker 2 (BullMQ re-queues the job once the dead worker's lock expires)…");
  worker2 = startWorker("worker 2");
  deadline = Date.now() + 10 * 60_000;
  let status = "running";
  while (status !== "completed" && status !== "failed") {
    if (Date.now() > deadline) throw new Error("the job didn't finish within 10 minutes");
    await sleep(1_000);
    const [j] = await db.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, jobId));
    status = j?.status ?? "missing";
  }

  // --- 5. Checks ---------------------------------------------------------------
  const events = await eventsOf(jobId);
  const count = (type: string, step: string, iteration = 1) =>
    events.filter((e) => isStep(e, type, step, iteration)).length;
  const after = events.filter((e) => e.id > lastIdAtKill);
  const [{ n: leftRows } = { n: 0 }] = (
    await pool.query<{ n: number }>(
      `select count(*)::int n from ${CHECKPOINT_SCHEMA}.checkpoints where thread_id = $1`,
      [jobId],
    )
  ).rows;
  const [job] = await db
    .select({ status: jobs.status, error: jobs.error })
    .from(jobs)
    .where(eq(jobs.id, jobId));

  console.log("\nEvents, by step pass (started / completed):");
  const passes = [
    ...new Set(
      events
        .filter((e) => e.type === "step_started")
        .map((e) => `${String(e.payload.step)}#${Number(e.payload.iteration) || 1}`),
    ),
  ];
  for (const p of passes) {
    const [step, it] = p.split("#") as [string, string];
    console.log(
      `  ${p.padEnd(12)} ${count("step_started", step, Number(it))} / ${count("step_completed", step, Number(it))}`,
    );
  }
  console.log();

  check(
    !atKill.some((e) => isStep(e, "step_completed", "analyst")) &&
      JSON.stringify(saved.next) === JSON.stringify(["analyst"]) &&
      (state.notes?.facts.length ?? 0) > 0,
    "killed DURING the analyst: no analyst result yet, and LangGraph's saved state says next = analyst, with the notes",
  );
  check(
    job?.status === "completed",
    `the job completed after the restart (status ${job?.status}${job?.error ? `: ${job.error}` : ""})`,
  );
  check(
    count("step_started", "researcher") === 1 &&
      !after.some((e) => e.payload.step === "researcher"),
    "the researcher ran ONCE: worker 2 wrote no researcher event (no step, no tokens)",
  );
  check(
    count("step_started", "analyst") === 2 && count("step_completed", "analyst") === 1,
    "analyst #1 started twice (killed, then resumed) and completed once",
  );
  check(
    worker2.lines.some((l) => l.includes("resuming from LangGraph checkpoint: next = analyst #1")),
    'worker 2 logged "resuming from LangGraph checkpoint: next = analyst #1"',
  );
  check(
    leftRows === 0,
    `the job's checkpoints were deleted once it completed (${leftRows} rows left, ${savedRows} at the kill)`,
  );
} finally {
  // --- Clean up: workers, queue, job, checkpoints ------------------------------
  for (const w of [worker1, worker2]) {
    if (w && alive(w.child)) {
      w.child.stdin?.write("stop\n"); // close politely, then make sure
      await Promise.race([w.exited, sleep(10_000)]);
      if (alive(w.child)) w.child.kill("SIGKILL");
    }
  }
  await queue.obliterate({ force: true });
  await queue.close();
  if (jobId && !keepJob) await db.delete(jobs).where(eq(jobs.id, jobId)); // events cascade
  if (jobId) await checkpointer.deleteThread(jobId); // no FK to jobs
  await redis.quit();
  await pool.end();
  console.log(
    `\n🧹 stopped the workers, deleted the scratch queue${jobId && !keepJob ? " and the job" : ""}` +
      (jobId && keepJob ? `\n   kept the job: http://localhost:3000/jobs/${jobId}` : ""),
  );
}

console.log(
  failures === 0
    ? "\n✅ The restarted worker resumed at the Analyst and skipped the Researcher"
    : `\n❌ ${failures} check(s) failed`,
);
process.exit(failures === 0 ? 0 : 1);
