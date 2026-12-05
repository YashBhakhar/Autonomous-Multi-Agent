// researcher output is cached per case in eval-data/report/inputs so every prompt version starts from
// the same notes (delete a file to re-run it). the run file is saved after each case, so runs resume.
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
// a different, smaller model with its own groq quota
const JUDGE_MODEL = "openai/gpt-oss-20b";
const DATA_DIR = new URL("../../eval-data/report/", import.meta.url);
const INPUTS_DIR = new URL("inputs/", DATA_DIR);
const RUNS_DIR = new URL("runs/", DATA_DIR);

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

const env = loadEnv(workerEnvSchema);
const tracing = initTracing(env);
const { db, pool } = createDb(env.DATABASE_URL, { maxConnections: 2 });
const chatModel = getChatModel({}, env);
// first live judge call got cut off at 2,048 tokens; 11+ verdicts need more room
const judgeModel = getChatModel(
  { temperature: 0, maxTokens: 4_096, reasoningEffort: "low" },
  { ...env, GROQ_MODEL: JUDGE_MODEL },
);
const embedder = createEmbedder({ env });
const tpm = Number(process.env.EVAL_TPM ?? 8_000);
const pacer = new TokenPacer(tpm, 3_500); // groq counts tpm per model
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

function meter(target: { input: number; output: number }, which: TokenPacer) {
  return async (u: LlmUsage): Promise<void> => {
    target.input += u.inputTokens;
    target.output += u.outputTokens;
    which.record(u.inputTokens + u.outputTokens);
    const waited = await which.waitForRoom();
    if (waited > 1_000) process.stdout.write(` [paced ${(waited / 1000).toFixed(0)}s]`);
  };
}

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
    return ResearcherOutputSchema.parse(frozen.output);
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
      // production graph, with the researcher node replaying the cached output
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
    // cleared by a successful judge
    judgeError: findingsOf(report).length > 0 ? "not judged yet" : null,
    missed: missedTerms(report, testCase.mustMention),
    tokens,
    drafts: report.review?.drafts ?? 1,
    ms: Date.now() - started - pacedMs,
    traceId: tracing.enabled ? jobTraceId(jobId) : null,
    jobId,
  };
}

// same id as the case, so the judge span lands in the case's trace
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
    // scores are upserts, so re-sending them pushes scorer fixes to langfuse too
    for (const name of SCORE_NAMES) {
      const value = result.scores[name];
      if (value !== null) await langfuse.score({ traceId: result.traceId, name, value });
    }
  } catch (err) {
    console.warn(`\n  ⚠️  Langfuse: ${String(err)} (the local results are saved anyway)`);
  }
}

// toJobError turns a long 429 wait (daily cap) into a non-retryable error
const isQuotaExhausted = (err: unknown) =>
  err instanceof Error &&
  /^LLM rate_limited 429/.test(err.message) &&
  !(err instanceof RetryableError);
let stopped: string | undefined;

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
      // save the agents' output right away so a judge failure can't waste it
      try {
        result = await withRetries(() => runAgents(testCase));
      } catch (err) {
        if (!isQuotaExhausted(err)) throw err;
        // groq's daily token cap: nothing to retry today, the same command resumes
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
      // on failure the case stays judge-pending and the next run re-judges it without agent calls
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
  await tracing.shutdown();
  await pool.end();
}
