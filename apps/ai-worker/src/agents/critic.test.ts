import { END } from "@langchain/langgraph";
import { SCRIPTED_USAGE, ScriptedChatModel } from "@repo/ai-core/testing";
import { ReportSchema } from "@repo/shared-types";
import type { Critique, CritiqueDraft, Evidence, ReportDraft } from "@repo/shared-types";
import { UnrecoverableError } from "bullmq";
import { describe, expect, it } from "vitest";
import {
  RESEARCH_RECURSION_LIMIT,
  buildResearchGraph,
  routeAfterCritic,
} from "../graph/research-graph.js";
import type { ResearchStateType, ReviewEntry } from "../graph/research-state.js";
import { parseDemoMarkers } from "../processor.js";
import { UNSUPPORTED_CLAIM, createAnalyst, withCitations } from "./analyst.js";
import {
  MAX_DRAFTS,
  checkCitations,
  chooseFinal,
  createCritic,
  criticPrompt,
  toCritique,
} from "./critic.js";

const SOURCE = "3f1c2b8e-9a4d-4c6b-8f2e-1a2b3c4d5e6f";
const evidence = (chunkId: number): Evidence => ({
  chunkId,
  sourceId: SOURCE,
  url: "https://example.com/rag",
  title: "RAG",
  headingPath: ["Challenges"],
  tokenCount: 100,
});
const plan = {
  topic: "RAG and hallucinations",
  summary: "How RAG reduces hallucinations and where it falls short.",
  keyQuestions: ["How does RAG help?", "Where does it fail?", "What improves it?"],
};
const notes = {
  facts: [
    { claim: "RAG grounds answers in retrieved documents.", chunkId: 40 },
    { claim: "RAG does not fully prevent hallucinations.", chunkId: 51 },
  ],
  gaps: ["How large is the reduction?"],
};
const allEvidence = [evidence(40), evidence(51), evidence(52)];
const draft = (text = "Answers are grounded in retrieved text."): ReportDraft => ({
  summary: "RAG reduces hallucinations by grounding answers, but does not remove them.",
  keyFindings: [{ text, citations: [40] }],
  opportunities: [],
  risks: [{ text: "Hallucinations can still happen.", citations: [51] }],
});
const report = withCitations(draft(), allEvidence);
const reviewing = {
  query: "Does RAG stop hallucinations?",
  plan,
  sourceId: null,
  evidence: allEvidence,
  notes,
  report,
  iteration: 1,
  reviews: [],
} as unknown as ResearchStateType;

const PASS: CritiqueDraft = { feedback: [], grounded: true, complete: true };
const FAIL: CritiqueDraft = {
  feedback: [
    {
      criterion: "grounded",
      where: "keyFindings[0]",
      problem: "Claims more than note 40 says.",
      fix: "Restate only what note 40 says.",
    },
  ],
  grounded: false,
  complete: true,
};

function scripted(replies: unknown[]) {
  return new ScriptedChatModel({ responses: replies.map((r) => JSON.stringify(r)) });
}

describe("critic node (7.4)", () => {
  it("passes a draft when the code check and the LLM both pass it", async () => {
    const model = scripted([PASS]);
    const usage: unknown[] = [];
    const critic = createCritic({ model, onUsage: async (u) => void usage.push(u) });

    const { critique, reviews } = await critic(reviewing);

    expect(critique).toEqual({
      pass: true,
      checks: { cited: true, grounded: true, complete: true },
      feedback: [],
    });
    expect(reviews).toEqual([{ iteration: 1, report, critique }]);
    expect(model.prompts[0]).toContain("keyFindings[0] (cites 40): Answers are grounded");
    expect(usage).toEqual([SCRIPTED_USAGE]);
  });

  it("fails a draft with the LLM's feedback", async () => {
    const critic = createCritic({ model: scripted([FAIL]) });
    const { critique } = await critic(reviewing);
    expect(critique?.pass).toBe(false);
    expect(critique?.checks.grounded).toBe(false);
    expect(critique?.feedback).toEqual(FAIL.feedback);
  });

  it("repairs verdicts that contradict the feedback (false with nothing to fix)", async () => {
    const model = scripted([{ ...FAIL, feedback: [] }, FAIL]);
    const { critique } = await createCritic({ model })(reviewing);
    expect(model.prompts[1]).toContain(
      "grounded: grounded is false, but no feedback item says what to fix",
    );
    expect(critique?.feedback).toHaveLength(1);
  });

  it("passes a 'nothing found' report without an LLM call", async () => {
    const model = scripted([]);
    const { critique } = await createCritic({ model })({
      ...reviewing,
      notes: { facts: [], gaps: ["Q?"] },
      report: ReportSchema.parse({ ...draft(), keyFindings: [], risks: [], citations: [] }),
    });
    expect(model.prompts).toHaveLength(0);
    expect(critique?.pass).toBe(true);
  });

  it("refuses to run without a draft (a wiring bug, not retryable)", async () => {
    await expect(
      createCritic({ model: scripted([]) })({ ...reviewing, report: undefined }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });
});

describe("checkCitations / toCritique / criticPrompt", () => {
  it("flags a point citing a chunk no note cites (code, no LLM)", () => {
    const bad = withCitations(
      { ...draft(), opportunities: [{ text: "Use better retrievers.", citations: [52] }] },
      allEvidence,
    );
    expect(checkCitations(bad, notes)).toEqual([
      expect.objectContaining({ criterion: "cited", where: "opportunities[0]" }),
    ]);
  });

  it("a failed code check fails the critique even if the LLM passed it", () => {
    const cited = [
      { criterion: "cited" as const, where: "risks[0]", problem: "xxxxxxxxxx", fix: "yyyyyyyyyy" },
    ];
    expect(toCritique(cited, PASS)).toMatchObject({ pass: false, checks: { cited: false } });
  });

  it("shows the key questions, the notes and the gaps", () => {
    const prompt = criticPrompt("q", plan, notes, report);
    expect(prompt).toContain("- Where does it fail?");
    expect(prompt).toContain('<fact chunk="51">RAG does not fully prevent hallucinations.</fact>');
    expect(prompt).toContain("- How large is the reduction?");
    expect(prompt).toContain("opportunities: (none)");
  });
});

const critiqueOf = (checks: Critique["checks"]): Critique => ({
  pass: checks.cited && checks.grounded && checks.complete,
  checks,
  feedback: [],
});
const entry = (iteration: number, checks: Critique["checks"]): ReviewEntry => ({
  iteration,
  report: withCitations(draft(`Draft ${iteration} says RAG grounds answers.`), allEvidence),
  critique: critiqueOf(checks),
});
const ok = { cited: true, grounded: true, complete: true };

describe("chooseFinal", () => {
  it("stores the draft that passed, verdict 'passed'", () => {
    const final = chooseFinal([entry(1, { ...ok, grounded: false }), entry(2, ok)]);
    expect(final.keyFindings[0]?.text).toContain("Draft 2");
    expect(final.review).toEqual({ verdict: "passed", drafts: 2, chosenDraft: 2, openIssues: [] });
  });

  it("after the cap, stores the draft with the most checks passed, 'unverified'", () => {
    const final = chooseFinal([
      entry(1, { ...ok, grounded: false, complete: false }),
      entry(2, { ...ok, complete: false }),
      entry(3, { ...ok, grounded: false, complete: false }),
    ]);
    expect(final.review).toMatchObject({ verdict: "unverified", drafts: 3, chosenDraft: 2 });
  });

  it("on a tie, prefers the later draft", () => {
    const final = chooseFinal([
      entry(1, { ...ok, complete: false }),
      entry(2, { ...ok, grounded: false }),
    ]);
    expect(final.review?.chosenDraft).toBe(2);
  });
});

describe("routeAfterCritic", () => {
  const at = (iteration: number, pass: boolean) =>
    ({ iteration, critique: critiqueOf({ ...ok, grounded: pass }) }) as ResearchStateType;

  it("ends on a pass, loops on a fail, and always ends at the cap", () => {
    expect(routeAfterCritic(at(1, true))).toBe(END);
    expect(routeAfterCritic(at(1, false))).toBe("analyst");
    expect(routeAfterCritic(at(MAX_DRAFTS - 1, false))).toBe("analyst");
    expect(routeAfterCritic(at(MAX_DRAFTS, false))).toBe(END);
  });
});

describe("the critic loop, end to end (scripted LLM)", () => {
  const researcher = async () => ({ plan, sourceId: null, evidence: allEvidence, notes });

  it("revises a weak first draft: analyst #2 sees the feedback, critic #2 passes it", async () => {
    const analystModel = scripted([draft()]); // only draft 2 calls the LLM
    const criticModel = scripted([FAIL, PASS]);
    const graph = buildResearchGraph({
      researcher,
      analyst: createAnalyst({ model: analystModel, weakFirstDraft: true }),
      critic: createCritic({ model: criticModel }),
    });

    const final = await graph.invoke({ query: "q" }, { recursionLimit: RESEARCH_RECURSION_LIMIT });

    expect(criticModel.prompts[0]).toContain(UNSUPPORTED_CLAIM); // the weak draft was reviewed
    expect(analystModel.prompts).toHaveLength(1);
    expect(analystModel.prompts[0]).toContain("<feedback>\n- [grounded] keyFindings[0]:");
    expect(analystModel.prompts[0]).toContain(UNSUPPORTED_CLAIM); // ...in <previous_draft>
    expect(final.reviews.map((r) => r.critique.pass)).toEqual([false, true]);
    expect(chooseFinal(final.reviews).review).toMatchObject({ verdict: "passed", chosenDraft: 2 });
  });

  it("stops after MAX_DRAFTS drafts when the critic never passes, within the recursion limit", async () => {
    const analystModel = scripted(Array.from({ length: MAX_DRAFTS }, () => draft()));
    const criticModel = scripted(Array.from({ length: MAX_DRAFTS }, () => FAIL));
    const graph = buildResearchGraph({
      researcher,
      analyst: createAnalyst({ model: analystModel }),
      critic: createCritic({ model: criticModel }),
    });

    const final = await graph.invoke({ query: "q" }, { recursionLimit: RESEARCH_RECURSION_LIMIT });

    expect(analystModel.prompts).toHaveLength(MAX_DRAFTS);
    expect(final.iteration).toBe(MAX_DRAFTS);
    expect(chooseFinal(final.reviews).review?.verdict).toBe("unverified");
  });

  it("the recursion limit is exact: one step less and the worst case fails", async () => {
    const graph = buildResearchGraph({
      researcher,
      analyst: createAnalyst({ model: scripted(Array.from({ length: 3 }, () => draft())) }),
      critic: createCritic({ model: scripted(Array.from({ length: 3 }, () => FAIL)) }),
    });
    await expect(
      graph.invoke({ query: "q" }, { recursionLimit: RESEARCH_RECURSION_LIMIT - 1 }),
    ).rejects.toThrow(/Recursion limit/i);
  });
});

describe("parseDemoMarkers", () => {
  it("removes the marker and turns the demo on", () => {
    expect(parseDemoMarkers("What is RAG? [demo:weak-draft]")).toEqual({
      query: "What is RAG?",
      weakFirstDraft: true,
    });
    expect(parseDemoMarkers("What is RAG?")).toEqual({
      query: "What is RAG?",
      weakFirstDraft: false,
    });
  });
});
