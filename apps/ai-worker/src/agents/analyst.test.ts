import { SCRIPTED_USAGE, ScriptedChatModel } from "@repo/ai-core/testing";
import { ReportSchema } from "@repo/shared-types";
import type { Evidence, ReportDraft } from "@repo/shared-types";
import { UnrecoverableError } from "bullmq";
import { describe, expect, it } from "vitest";
import { buildResearchGraph } from "../graph/research-graph.js";
import type { ResearchStateType } from "../graph/research-state.js";
import { createAnalyst, nothingFoundReport, withCitations } from "./analyst.js";

const SOURCE = "3f1c2b8e-9a4d-4c6b-8f2e-1a2b3c4d5e6f";
const evidence = (chunkId: number, headingPath = ["Challenges"]): Evidence => ({
  chunkId,
  sourceId: SOURCE,
  url: "https://example.com/rag",
  title: "RAG",
  headingPath,
  tokenCount: 100,
});
const plan = {
  topic: "RAG and hallucinations",
  summary: "How RAG reduces hallucinations and where it falls short.",
  keyQuestions: ["How does RAG help?", "Where does it fail?", "What improves it?"],
};
const state = {
  query: "Does RAG stop hallucinations?",
  plan,
  sourceId: null,
  evidence: [evidence(40, []), evidence(51), evidence(52)],
  notes: {
    facts: [
      { claim: "RAG grounds answers in retrieved documents.", chunkId: 40 },
      { claim: "RAG does not fully prevent hallucinations.", chunkId: 51 },
    ],
    gaps: ["How large is the reduction?"],
  },
} as ResearchStateType;
const draft = (...ids: number[]): ReportDraft => ({
  summary: "RAG reduces hallucinations by grounding answers, but does not remove them.",
  keyFindings: [{ text: "Answers are grounded in retrieved text.", citations: ids }],
  opportunities: [],
  risks: [{ text: "Hallucinations can still happen.", citations: [51] }],
});

function setup(replies: unknown[]) {
  const model = new ScriptedChatModel({ responses: replies.map((r) => JSON.stringify(r)) });
  const usage: unknown[] = [];
  const analyst = createAnalyst({ model, onUsage: async (u) => void usage.push(u) });
  return { model, usage, analyst };
}

describe("analyst node (7.3)", () => {
  it("turns the notes into a Report whose citations are built from the evidence", async () => {
    const { model, analyst } = setup([draft(40)]);

    const { report } = await analyst(state);

    expect(model.prompts[0]).toContain(
      '<fact chunk="40">RAG grounds answers in retrieved documents.</fact>',
    );
    expect(model.prompts[0]).toContain("- How large is the reduction?");
    expect(ReportSchema.parse(report).citations).toEqual([
      { chunkId: 40, url: "https://example.com/rag", title: "RAG", section: "(intro)" },
      { chunkId: 51, url: "https://example.com/rag", title: "RAG", section: "Challenges" },
    ]);
  });

  it("repairs a citation to a chunk that is not in the notes (52 is evidence, not a note)", async () => {
    const { model, usage, analyst } = setup([draft(52), draft(40)]);

    const { report } = await analyst(state);

    expect(model.prompts[1]).toContain(
      "keyFindings.0.citations.0: 52 is not a chunk id from the notes (40, 51)",
    );
    expect(report?.keyFindings[0]?.citations).toEqual([40]);
    expect(usage).toEqual([SCRIPTED_USAGE, SCRIPTED_USAGE]);
  });

  it("fails the job, without retries, if the citation is still wrong after the repair", async () => {
    const { analyst } = setup([draft(99), draft(99)]);
    await expect(analyst(state)).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it("writes a 'nothing found' report without an LLM call when there are no facts", async () => {
    const { model, analyst } = setup([]);

    const { report } = await analyst({ ...state, notes: { facts: [], gaps: ["Q?"] } });

    expect(model.prompts).toHaveLength(0);
    expect(report).toMatchObject({ keyFindings: [], citations: [] });
    expect(report?.summary).toContain("Open questions: Q?");
  });

  it("refuses to run before the Researcher (a wiring bug, not retryable)", async () => {
    const { analyst } = setup([]);
    await expect(analyst({ query: "q" } as ResearchStateType)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
  });
});

describe("withCitations / nothingFoundReport", () => {
  it("lists each cited chunk once, in order of first use", () => {
    const report = withCitations(
      {
        ...draft(51, 40),
        opportunities: [{ text: "Better retrievers help.", citations: [40] }],
      },
      state.evidence!,
    );
    expect(report.citations.map((c) => c.chunkId)).toEqual([51, 40]);
  });

  it("the nothing-found report is schema-valid even with no gaps", () => {
    expect(ReportSchema.safeParse(nothingFoundReport([])).success).toBe(true);
  });
});

describe("research graph (7.3)", () => {
  const researcher = async () => ({
    plan,
    sourceId: null,
    evidence: state.evidence,
    notes: state.notes,
  });
  const critic = async () => ({});

  it("runs researcher → analyst → critic and ends with the report in the state", async () => {
    const { analyst } = setup([draft(40)]);
    const final = await buildResearchGraph({ researcher, analyst, critic }).invoke({ query: "q" });
    expect(ReportSchema.parse(final.report).keyFindings).toHaveLength(1);
  });

  it("passes a node's error out of invoke() unchanged, so BullMQ sees its class", async () => {
    const boom = new UnrecoverableError("bad");
    const failing = async () => Promise.reject(boom);
    await expect(
      buildResearchGraph({ researcher, analyst: failing, critic }).invoke({ query: "q" }),
    ).rejects.toBe(boom);
  });
});
