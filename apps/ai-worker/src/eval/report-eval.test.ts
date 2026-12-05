import { ScriptedChatModel } from "@repo/ai-core/testing";
import { ReportSchema } from "@repo/shared-types";
import type { Report } from "@repo/shared-types";
import { describe, expect, it } from "vitest";
import { ANALYST_SYSTEM_PROMPTS, createAnalyst } from "../agents/analyst.js";
import type { ResearchStateType } from "../graph/research-state.js";
import { judgeGroundedness, verdictSchemaFor } from "./judge.js";
import { REPORT_CASES } from "./report-cases.js";
import type { ReportCase } from "./report-cases.js";
import {
  compareCases,
  missedTerms,
  normaliseForMatch,
  rescoreRun,
  scoreCase,
  scoreCoverage,
  summariseRun,
} from "./report-scores.js";
import type { CaseResult, RunResult } from "./report-scores.js";
import { quotaHint } from "./quota-hint.js";
import { TokenPacer } from "./token-pacer.js";

const report = (over: Partial<Report> = {}): Report =>
  ReportSchema.parse({
    summary: "Google's Bard demo got a James Webb Space Telescope fact wrong; the stock fell.",
    keyFindings: [{ text: "The error cost about $100 billion in market value.", citations: [41] }],
    opportunities: [],
    risks: [],
    citations: [{ chunkId: 41, url: "https://example.com", title: "RAG", section: "Limits" }],
    review: { verdict: "passed", drafts: 1, chosenDraft: 1, openIssues: [] },
    ...over,
  });
const bard = REPORT_CASES.find((c) => c.id === "bard")!;
const outOfScope = REPORT_CASES.find((c) => c.kind === "out-of-scope")!;
const nothingFound = report({
  keyFindings: [],
  citations: [],
  summary: "The sources searched did not contain information that answers this request.",
});

describe("the eval set", () => {
  it("has 15 cases with unique ids, lower-case terms, and the right shape per kind", () => {
    expect(REPORT_CASES).toHaveLength(15);
    expect(new Set(REPORT_CASES.map((c) => c.id)).size).toBe(15);
    for (const c of REPORT_CASES) {
      expect(c.mustMention.length > 0).toBe(c.kind === "answerable");
      for (const alt of c.mustMention.flat()) expect(alt).toBe(alt.toLowerCase());
    }
  });
});

describe("scores", () => {
  it("coverage: a group passes if ANY alternative appears, case-insensitively", () => {
    expect(scoreCoverage(report(), bard.mustMention)).toBe(1); // "James Webb", "$100 billion"
    const vague = report({
      summary: "Bard made an error in a demo, which was costly for Google overall.",
    });
    vague.keyFindings = [{ text: "Investors reacted badly to the mistake.", citations: [41] }];
    expect(scoreCoverage(vague, bard.mustMention)).toBe(0);
    expect(missedTerms(vague, bard.mustMention)).toEqual(["james webb|telescope", "100 billion"]);
  });

  it("an answerable case: citations, coverage and the judge's grounded score make up quality", () => {
    const s = scoreCase(bard, report(), 0.5);
    expect(s).toEqual({
      citations: 1,
      coverage: 1,
      grounded: 0.5,
      abstain: null,
      criticPass: 1,
      quality: 2.5 / 3,
    });
  });

  it("an out-of-scope case: only abstaining counts; ANY finding there is unsupported", () => {
    expect(scoreCase(outOfScope, nothingFound, null)).toMatchObject({
      abstain: 1,
      grounded: null,
      quality: 1,
    });
    expect(scoreCase(outOfScope, report(), 1)).toMatchObject({ abstain: 0, quality: 0.5 });
  });

  it("an answerable case with no findings fails citations, and has nothing to judge", () => {
    expect(scoreCase(bard, nothingFound, null)).toMatchObject({ citations: 0, grounded: null });
  });
});

describe("typography (found in the first live run)", () => {
  // Copied from the real report: U+202F narrow no-break space, U+2011
  // non-breaking hyphen, U+2019 curly apostrophe.
  const live = "an estimated $100 billion drop in Google’s stock; large‑language model";

  it("matches terms across odd spaces, dashes and quotes", () => {
    expect(normaliseForMatch(live)).toBe(
      "an estimated $100 billion drop in google's stock; large-language model",
    );
    const r = report({ summary: live });
    r.keyFindings = [{ text: "James Webb Space Telescope details were wrong.", citations: [41] }];
    expect(missedTerms(r, bard.mustMention)).toEqual([]);
  });

  it("rescoreRun re-grades stored reports with the current scorer, keeping the judge's verdicts", () => {
    const r = report({ summary: live });
    r.keyFindings = [{ text: "James Webb Space Telescope details were wrong.", citations: [41] }];
    const stale: RunResult = {
      runName: "a",
      promptVersion: "v1",
      model: "m",
      judgeModel: "j",
      startedAt: "",
      updatedAt: "",
      cases: {
        bard: {
          id: "bard",
          query: bard.query,
          kind: "answerable",
          report: r,
          // As the buggy scorer saved it: coverage 0.5, "100 billion" missed.
          scores: {
            quality: 0.83,
            grounded: 1,
            coverage: 0.5,
            citations: 1,
            abstain: null,
            criticPass: 1,
          },
          judged: [
            { where: "keyFindings[0]", supported: true, reason: "stated" },
            { where: "keyFindings[1]", supported: false, reason: "not stated" },
          ],
          missed: ["100 billion"],
          tokens: { input: 1, output: 1 },
          drafts: 1,
          ms: 1,
          traceId: null,
        },
      },
    };
    const fixed = rescoreRun(stale, REPORT_CASES).cases.bard!;
    expect(fixed.scores.coverage).toBe(1);
    expect(fixed.scores.grounded).toBe(0.5); // from the stored verdicts
    expect(fixed.missed).toEqual([]);
  });
});

describe("runs", () => {
  const result = (
    id: string,
    quality: number,
    kind: ReportCase["kind"] = "answerable",
  ): CaseResult => ({
    id,
    query: id,
    kind,
    report: report(),
    scores: { quality, grounded: quality, coverage: 1, citations: 1, abstain: null, criticPass: 1 },
    judged: null,
    missed: [],
    tokens: { input: 1000, output: 200 },
    drafts: 1,
    ms: 10,
    traceId: null,
  });
  const run = (name: string, ...cases: CaseResult[]): RunResult => ({
    runName: name,
    promptVersion: "v1",
    model: "m",
    judgeModel: "j",
    startedAt: "",
    updatedAt: "",
    cases: Object.fromEntries(cases.map((c) => [c.id, c])),
  });

  it("summarises means (skipping nulls) and cost", () => {
    const s = summariseRun(run("a", result("x", 1), result("y", 0.5)));
    expect(s.scores.quality).toBe(0.75);
    expect(s.scores.abstain).toBeNull();
    expect(s.tokens).toBe(2400);
  });

  it("lists per-case changes, biggest first", () => {
    const a = run("a", result("x", 1), result("y", 0.5), result("z", 0.8));
    const b = run("b", result("x", 0.9), result("y", 1), result("z", 0.8));
    expect(compareCases(a, b).map((c) => [c.id, c.delta && Number(c.delta.toFixed(2))])).toEqual([
      ["y", 0.5],
      ["x", -0.1],
      ["z", 0],
    ]);
  });
});

describe("TokenPacer", () => {
  it("waits until the oldest tokens leave the 60 s window, then lets the next call go", async () => {
    let now = 0;
    const slept: number[] = [];
    const pacer = new TokenPacer(
      8_000,
      3_500,
      () => now,
      async (ms) => {
        slept.push(ms);
        now += ms;
      },
    );
    pacer.record(3_000); // t=0
    expect(await pacer.waitForRoom()).toBe(0); // 3000 + 3500 ≤ 8000
    now = 10_000;
    pacer.record(3_000); // t=10s: 6000 used, no room for 3500 more
    const waited = await pacer.waitForRoom();
    expect(waited).toBe(50_050); // until t=60s(+50ms), when the first 3000 expire
    expect(pacer.used()).toBe(3_000);
  });
});

describe("quotaHint", () => {
  it("keeps the limit, the numbers and the wait, and drops the organization id", () => {
    const message =
      "LLM rate_limited 429: Rate limit reached for model `openai/gpt-oss-120b` in organization " +
      "`org_SECRETISH` service tier `on_demand` on tokens per day (TPD): Limit 200000, Used 199870, " +
      "Requested 3011. Please try again in 21m40.5s. Need more tokens? Upgrade to Dev Tier";
    expect(quotaHint(message)).toBe(
      "tokens per day (TPD): Limit 200000, Used 199870, Requested 3011: try again in 21m40.5s",
    );
  });

  it("falls back to the start of an unexpected message", () => {
    expect(quotaHint("LLM rate_limited 429: slow down")).toBe("LLM rate_limited 429: slow down");
  });
});

describe("judgeGroundedness", () => {
  const passages = new Map([
    [41, "This error contributed to a $100 billion decline in Google's stock value."],
  ]);

  it("scores the share of claims the judge supports, and sends it the raw passages", async () => {
    const r = report({
      keyFindings: [
        { text: "The error cost about $100 billion in market value.", citations: [41] },
        { text: "Google fired the Bard team afterwards.", citations: [41] },
      ],
    });
    const model = new ScriptedChatModel({
      responses: [
        JSON.stringify({
          verdicts: [
            { id: "keyFindings[0]", supported: true, reason: "The passage states the decline." },
            { id: "keyFindings[1]", supported: false, reason: "Nothing about firing anyone." },
          ],
        }),
      ],
    });
    const verdict = await judgeGroundedness(
      { model },
      "What did the Bard error cost?",
      r,
      passages,
    );
    expect(verdict?.score).toBe(0.5);
    expect(verdict?.judged.map((j) => j.supported)).toEqual([true, false]);
    expect(model.prompts[0]).toContain("$100 billion decline in Google's stock value");
  });

  it("requires exactly one verdict per claim (a missing one goes through the repair loop)", () => {
    const schema = verdictSchemaFor(["keyFindings[0]", "risks[0]"]);
    const one = { verdicts: [{ id: "keyFindings[0]", supported: true, reason: "ok, stated." }] };
    expect(schema.safeParse(one).success).toBe(false);
  });

  it("returns null for a report without findings: nothing to judge, no LLM call", async () => {
    const model = new ScriptedChatModel({ responses: [] });
    expect(await judgeGroundedness({ model }, "q", nothingFound, passages)).toBeNull();
    expect(model.prompts).toHaveLength(0);
  });
});

describe("analyst prompt versions", () => {
  it("v1 is the default (production); v2 sends the stricter rules", async () => {
    const state = {
      query: "What did the Bard error cost?",
      plan: {
        topic: "Bard",
        summary: "What went wrong in the Bard demo.",
        keyQuestions: ["What?", "Cost?", "Why?"],
      },
      sourceId: null,
      evidence: [
        {
          chunkId: 41,
          sourceId: "3f1c2b8e-9a4d-4c6b-8f2e-1a2b3c4d5e6f",
          url: "https://example.com",
          title: "RAG",
          headingPath: [],
          tokenCount: 100,
        },
      ],
      notes: {
        facts: [{ claim: "The error preceded a $100 billion stock decline.", chunkId: 41 }],
        gaps: [],
      },
      iteration: 0,
    } as unknown as ResearchStateType;
    const draft = JSON.stringify({
      summary:
        "The Bard demo error was followed by a $100 billion decline in Google's stock value.",
      keyFindings: [{ text: "The stock fell by about $100 billion.", citations: [41] }],
      opportunities: [],
      risks: [],
    });
    const sent: string[] = [];
    for (const promptVersion of [undefined, "v2"] as const) {
      const model = new ScriptedChatModel({ responses: [draft] });
      // The ScriptedChatModel records the joined system + user text.
      await createAnalyst({ model, ...(promptVersion ? { promptVersion } : {}) })(state);
      sent.push(model.prompts[0]!);
    }
    expect(sent[0]).toContain(ANALYST_SYSTEM_PROMPTS.v1.slice(0, 200));
    expect(sent[1]).toContain("Write each finding, opportunity and risk from ONE note");
    expect(sent[0]).not.toContain("from ONE note");
  });
});
