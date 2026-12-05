/**
 * Phase 10.3: the REPORT eval. Runs every case in report-cases.ts through
 * the Analyst + Critic with one prompt version, scores the reports, and saves
 * the run, so two versions can be compared (`pnpm eval:compare`).
 *
 *   pnpm eval:report --prompt v1                 → run "analyst-v1"
 *   pnpm eval:report --prompt v2 --run my-run    → a named run
 *   pnpm eval:report --prompt v1 --cases bard,retro
 *
 * LIVE LLM CALLS (Groq + Gemini): mind the free-tier quota.
 *
 * Holding everything else fixed: the Researcher runs ONCE per case and its
 * output (plan, evidence, notes) is frozen in eval-data/report/inputs/. Every
 * prompt version then starts from the SAME notes, so a score difference
 * comes from the Analyst prompt, not from a different search or different
 * notes (and the Researcher's ~5K tokens per case are spent once, not per
 * run). Delete an input file to re-run that case's Researcher.
 *
 * RESUMABLE: the run file is saved after every case, and finished cases are
 * skipped. If Groq's daily cap stops a run, run the same command tomorrow.
 * Pacing: a TokenPacer keeps each model under 8K tokens/minute (EVAL_TPM).
 *
 * Scores and traces also go to Langfuse (dataset "research-report-eval", one
 * run per prompt version) when LANGFUSE_* keys are set.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createEmbedder, getChatModel, initTracing, jobTraceId, traceJob } from "@repo/ai-core";
import type { LlmUsage } from "@repo/ai-core";
import { loadEnv } from "@repo/config/env";
import { chunks, createDb } from "@repo/db";
import { ResearcherOutputSchema } from "@repo/shared-types";
import type { ResearcherOutput } from "@repo/shared-types";
import { inArray } from "drizzle-orm";
import { ANALYST_PROMPT_VERSIONS, createAnalyst } from "../agents/analyst.js";
import type { AnalystPromptVersion } from "../agents/analyst.js";
import { chooseFinal, createCritic } from "../agents/critic.js";
import { createResearcher, researchToolsFor } from "../agents/researcher.js";
import { workerEnvSchema } from "../env.js";
import { RESEARCH_RECURSION_LIMIT, buildResearchGraph } from "../graph/research-graph.js";
import { RetryableError, toJobError } from "../retry.js";
import { createSummariser } from "../steps/summarise.js";
import { judgeGroundedness } from "./judge.js";
import { LangfuseDatasets } from "./langfuse-datasets.js";
import { REPORT_CASES } from "./report-cases.js";
import type { ReportCase } from "./report-cases.js";
import {
  SCORE_NAMES,
  findingsOf,
  missedTerms,
  rescoreRun,
  scoreCase,
  summariseRun,
} from "./report-scores.js";
import type { CaseResult, RunResult } from "./report-scores.js";
import { quotaHint } from "./quota-hint.js";
import { TokenPacer } from "./token-pacer.js";

const DATASET = "research-report-eval";
/** A different (smaller) model than the one being judged, with its own Groq quota. */
const JUDGE_MODEL = "openai/gpt-oss-20b";
const DATA_DIR = new URL("../../eval-data/report/", import.meta.url);
const INPUTS_DIR = new URL("inputs/", DATA_DIR);
const RUNS_DIR = new URL("runs/", DATA_DIR);

// --- Arguments ----------------------------------------------------------------------
const { values: args } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"), // pnpm passes a literal "--"
  options: {
    prompt: { type: "string" },
    run: { type: "string" },
    cases: { type: "string" },
  },
});
const promptArg = args.prompt as AnalystPromptVersion | undefined;
if (!promptArg || !ANALYST_PROMPT_VERSIONS.includes(promptArg)) {
  console.error(
    `Usage: pnpm eval:report --prompt ${ANALYST_PROMPT_VERSIONS.join("|")} [--run name] [--cases a,b]`,
  );
  process.exit(1);
}
const promptVersion: AnalystPromptVersion = promptArg;
const runName = args.run ?? `analyst-${promptVersion}`;
const selected = args.cases ? new Set(args.cases.split(",")) : null;
const cases = REPORT_CASES.filter((c) => !selected || selected.has(c.id));
if (cases.length === 0) throw new Error(`no case matches --cases ${args.cases}`);

// --- Set up -------------------------------------------------------------------------
const env = loadEnv(workerEnvSchema);
const tracing = initTracing(env);
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 2 });
const chatModel = getChatModel({}, env);
// The judge: deterministic-ish (temperature 0), little hidden reasoning, and
// room for 11+ verdicts (its first live call was cut off at 2,048 tokens).
const judgeModel = getChatModel(
  { temperature: 0, maxTokens: 4_096, reasoningEffort: "low" },
  { ...env, GROQ_MODEL: JUDGE_MODEL },
);
const embedder = createEmbedder({ env });
const tpm = Number(process.env.EVAL_TPM ?? 8_000);
const pacer = new TokenPacer(tpm, 3_500); // the model under test (Groq counts per model)
const judgePacer = new TokenPacer(tpm, 3_500);
const langfuse =
  env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY
    ? new LangfuseDatasets({
        baseUrl: env.LANGFUSE_BASE_URL,
        publicKey: env.LANGFUSE_PUBLIC_KEY,
        secretKey: env.LANGFUSE_SECRET_KEY,
      })
    : null;

for (const dir of [INPUTS_DIR, RUNS_DIR]) mkdirSync(dir, { recursive: true });
const runFile = new URL(`${runName}.json`, RUNS_DIR);
// An existing run is re-graded with the current scorers (see rescoreRun).
const run: RunResult = existsSync(runFile)
  ? rescoreRun(JSON.parse(readFileSync(runFile, "utf8")) as RunResult, REPORT_CASES)
  : {
      runName,
      promptVersion,
      model: env.GROQ_MODEL,
      judgeModel: JUDGE_MODEL,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cases: {},
    };
if (run.promptVersion !== promptVersion) {
  throw new Error(
    `run "${runName}" was made with prompt ${run.promptVersion}, not ${promptVersion}`,
  );
}
const save = () => {
  run.updatedAt = new Date().toISOString();
  writeFileSync(runFile, `${JSON.stringify(run, null, 2)}\n`);
};

/** Records a call's tokens, then waits until the next call fits in the minute. */
function meter(target: { input: number; output: number }, which: TokenPacer) {
  return async (u: LlmUsage): Promise<void> => {
    target.input += u.inputTokens;
    target.output += u.outputTokens;
    which.record(u.inputTokens + u.outputTokens);
    const waited = await which.waitForRoom();
    if (waited > 1_000) process.stdout.write(` [paced ${(waited / 1000).toFixed(0)}s]`);
  };
}

// --- The Researcher, once per case (frozen input) -------------------------------------
interface FrozenInput {
  query: string;
  model: string;
  createdAt: string;
  tokens: { input: number; output: number };
  output: ResearcherOutput;
}

async function researcherInput(testCase: ReportCase): Promise<ResearcherOutput> {
  const file = new URL(`${testCase.id}.json`, INPUTS_DIR);
  if (existsSync(file)) {
    const frozen = JSON.parse(readFileSync(file, "utf8")) as FrozenInput;
    if (frozen.query !== testCase.query) {
      throw new Error(
        `${testCase.id}: the case's query changed; delete ${file.pathname} to re-run its Researcher`,
      );
    }
    return ResearcherOutputSchema.parse(frozen.output); // checked on the way back in
  }
  const tokens = { input: 0, output: 0 };
  const onUsage = meter(tokens, pacer);
  const researcher = createResearcher({
    model: chatModel,
    summarise: createSummariser(chatModel, { timeoutMs: env.LLM_TIMEOUT_MS }),
    tools: researchToolsFor(db, embedder),
    timeoutMs: env.LLM_TIMEOUT_MS,
    onUsage,
  });
  const output = await traceJob(
    randomUUID(),
    {
      name: "eval researcher",
      input: { query: testCase.query },
      metadata: { caseId: testCase.id },
    },
    async () =>
      ResearcherOutputSchema.parse(
        await researcher({ query: testCase.query, url: undefined } as never),
      ),
  );
  const frozen: FrozenInput = {
    query: testCase.query,
    model: env.GROQ_MODEL,
    createdAt: new Date().toISOString(),
    tokens,
    output,
  };
  writeFileSync(file, `${JSON.stringify(frozen, null, 2)}\n`);
  process.stdout.write(` [researcher ${tokens.input + tokens.output} tok]`);
  return output;
}

// --- One case: the agents, then the judge (each saved on its own) ------------------
/**
 * Retries a phase on a 429 or a provider blip (as told by Retry-After, or 30 s),
 * at most 4 attempts. Other errors are thrown at once.
 */
async function withRetries<T>(phase: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await phase();
    } catch (raw) {
      const err = toJobError(raw);
      if (!(err instanceof RetryableError) || attempt >= 4) throw err;
      const ms = err.retryAfterMs ?? 30_000;
      process.stdout.write(` [${err.message.slice(0, 40)}… retry in ${Math.ceil(ms / 1000)}s]`);
      await new Promise((r) => setTimeout(r, ms));
    }
  }
}

/** Analyst + Critic on the frozen notes, in this case's own trace. */
async function runAgents(testCase: ReportCase): Promise<CaseResult> {
  const input = await researcherInput(testCase);
  const tokens = { input: 0, output: 0 };
  const onUsage = meter(tokens, pacer);
  const jobId = randomUUID();
  const started = Date.now();
  let pacedMs = 0;
  const timedOnUsage = async (u: LlmUsage) => {
    const t = Date.now();
    await onUsage(u);
    pacedMs += Date.now() - t;
  };

  const report = await traceJob(
    jobId,
    {
      name: `eval ${runName}`,
      input: { query: testCase.query },
      metadata: { runName, caseId: testCase.id, promptVersion },
    },
    async () => {
      // The graph as in production, with the Researcher node replaying the
      // frozen output instead of calling the model again.
      const graph = buildResearchGraph({
        researcher: async () => input,
        analyst: createAnalyst({
          model: chatModel,
          timeoutMs: env.LLM_TIMEOUT_MS,
          onUsage: timedOnUsage,
          promptVersion,
        }),
        critic: createCritic({
          model: chatModel,
          timeoutMs: env.LLM_TIMEOUT_MS,
          onUsage: timedOnUsage,
        }),
      });
      const state = await graph.invoke(
        { query: testCase.query, url: undefined },
        { recursionLimit: RESEARCH_RECURSION_LIMIT },
      );
      return chooseFinal(state.reviews);
    },
  );

  return {
    id: testCase.id,
    query: testCase.query,
    kind: testCase.kind,
    report,
    scores: scoreCase(testCase, report, null),
    judged: null,
    // Set to null by a successful judge (or when there is nothing to judge).
    judgeError: findingsOf(report).length > 0 ? "not judged yet" : null,
    missed: missedTerms(report, testCase.mustMention),
    tokens,
    drafts: report.review?.drafts ?? 1,
    ms: Date.now() - started - pacedMs,
    traceId: tracing.enabled ? jobTraceId(jobId) : null,
    jobId,
  };
}

/**
 * The judge, on the RAW passages each claim cites. Runs in the SAME trace as
 * the case (traceJob with the same id adds a root span to that trace).
 */
async function judgeCase(testCase: ReportCase, result: CaseResult): Promise<void> {
  const tokens = { input: 0, output: 0 };
  const verdict = await traceJob(
    result.jobId ?? randomUUID(),
    { name: `eval ${runName} judge`, metadata: { runName, caseId: testCase.id } },
    async () => {
      const ids = [...new Set(result.report.citations.map((c) => c.chunkId))];
      const rows = ids.length
        ? await db
            .select({ id: chunks.id, content: chunks.content })
            .from(chunks)
            .where(inArray(chunks.id, ids))
        : [];
      return judgeGroundedness(
        { model: judgeModel, timeoutMs: env.LLM_TIMEOUT_MS, onUsage: meter(tokens, judgePacer) },
        testCase.query,
        result.report,
        new Map(rows.map((r) => [r.id, r.content])),
      );
    },
  );
  result.judged = verdict?.judged ?? null;
  result.judgeError = null;
  result.scores = scoreCase(testCase, result.report, verdict?.score ?? null);
}

/** Langfuse: link the trace to the dataset item under this run, and attach the scores. */
async function report(
  testCase: ReportCase,
  result: CaseResult,
  { link }: { link: boolean },
): Promise<void> {
  if (!langfuse || !result.traceId) return;
  try {
    if (link) {
      await langfuse.linkRun({
        runName,
        runDescription: `Analyst prompt ${promptVersion}, ${env.GROQ_MODEL}; judge ${JUDGE_MODEL}`,
        datasetItemId: `report-eval-${testCase.id}`,
        traceId: result.traceId,
        metadata: { promptVersion },
      });
    }
    // Scores are upserts: re-sent for earlier cases too, so a scorer fix
    // (rescoreRun) also reaches Langfuse.
    for (const name of SCORE_NAMES) {
      const value = result.scores[name];
      if (value !== null) await langfuse.score({ traceId: result.traceId, name, value });
    }
  } catch (err) {
    console.warn(`\n  ⚠️  Langfuse: ${String(err)} (the local results are saved anyway)`);
  }
}

/** The provider's daily quota is used up (toJobError makes a long 429 wait unrecoverable). */
const isQuotaExhausted = (err: unknown) =>
  err instanceof Error &&
  /^LLM rate_limited 429/.test(err.message) &&
  !(err instanceof RetryableError);
let stopped: string | undefined;

// --- Main -------------------------------------------------------------------------------
const fmt = (v: number | null) => (v === null ? "  -  " : v.toFixed(2).padStart(5));
try {
  console.log(
    `🧪 report eval "${runName}": prompt ${promptVersion}, ${env.GROQ_MODEL}, judge ${JUDGE_MODEL}, ${tpm} tok/min`,
  );
  if (langfuse) {
    await langfuse.ensureDataset(
      DATASET,
      "Phase 10.3: research requests with expected report properties",
    );
    for (const c of REPORT_CASES) {
      await langfuse.upsertItem({
        datasetName: DATASET,
        id: `report-eval-${c.id}`,
        input: { query: c.query },
        expectedOutput: { kind: c.kind, mustMention: c.mustMention },
      });
    }
  } else {
    console.log("   (no LANGFUSE_* keys: results saved locally only)");
  }

  for (const testCase of cases) {
    if (stopped) break;
    let result = run.cases[testCase.id];
    if (result && !result.judgeError) {
      await report(testCase, result, { link: false }); // re-sync its (re-graded) scores
      console.log(`  ✓ ${testCase.id.padEnd(20)} (done in an earlier session)`);
      continue;
    }
    process.stdout.write(`  … ${testCase.id.padEnd(20)}`);
    if (!result) {
      // Phase 1, the agents: saved at once, so a judge failure can't waste them.
      try {
        result = await withRetries(() => runAgents(testCase));
      } catch (err) {
        if (!isQuotaExhausted(err)) throw err;
        // Groq's DAILY token cap (200K/day on the free tier): nothing to retry
        // today. Everything finished so far is saved; the same command resumes.
        stopped = (err as Error).message;
        console.log(`

⏸  Stopped by Groq's limit: ${quotaHint(stopped)}
   Saved so far. Run the same command later to continue.`);
        process.exitCode = 2;
        break;
      }
      run.cases[testCase.id] = result;
      save();
      await report(testCase, result, { link: true });
    } else {
      process.stdout.write(" [report from an earlier session, judging it]");
    }
    if (result.judgeError) {
      // Phase 2, the judge. If it fails, the case stays "judge pending" and
      // the next run of this command judges it again (no agent tokens).
      try {
        await withRetries(() => judgeCase(testCase, result!));
      } catch (err) {
        result.judgeError = err instanceof Error ? err.message : String(err);
        process.stdout.write(
          ` [⚠️  judge failed, will retry next run: ${result.judgeError.slice(0, 80)}]`,
        );
      }
      save();
      await report(testCase, result, { link: false });
    }
    const s = result.scores;
    console.log(
      ` quality ${fmt(s.quality)}  grounded ${fmt(s.grounded)}  coverage ${fmt(s.coverage)}  ` +
        `drafts ${result.drafts}  ${result.tokens.input + result.tokens.output} tok`,
    );
  }

  const pending = Object.values(run.cases)
    .filter((r) => r.judgeError)
    .map((r) => r.id);
  if (pending.length)
    console.log(`
⚠️  judge pending for: ${pending.join(", ")}. Run the same command again.`);

  const summary = summariseRun(run);
  console.log(`\n${runName}: ${summary.cases}/${REPORT_CASES.length} cases`);
  console.table(
    Object.fromEntries(
      SCORE_NAMES.map((name) => [name, { mean: summary.scores[name]?.toFixed(3) ?? "-" }]),
    ),
  );
  console.log(
    `tokens (analyst + critic): ${summary.tokens}, mean drafts ${summary.meanDrafts?.toFixed(2)}`,
  );
  console.log(`saved: ${runFile.pathname}`);
} finally {
  await tracing.shutdown(); // flush the last spans
  await pool.end();
}
