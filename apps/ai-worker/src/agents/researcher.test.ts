import { SCRIPTED_USAGE, ScriptedChatModel } from "@repo/ai-core/testing";
import { ResearcherOutputSchema } from "@repo/shared-types";
import { UnrecoverableError } from "bullmq";
import { describe, expect, it, vi } from "vitest";
import { buildResearcherOnlyGraph } from "../graph/research-graph.js";
import { FetchSourceError } from "../ingest/errors.js";
import type { ChunkHit } from "../retrieval/index.js";
import { RetryableError } from "../retry.js";
import { createSummariser } from "../steps/summarise.js";
import { createResearcher, notesSchemaFor, selectEvidence } from "./researcher.js";
import type { ResearchTools } from "./researcher.js";

const SOURCE = "3f1c2b8e-9a4d-4c6b-8f2e-1a2b3c4d5e6f";
const plan = {
  topic: "Retrieval-augmented generation",
  summary: "How RAG grounds model answers in retrieved documents, and its limits.",
  keyQuestions: ["How does RAG work?", "Why does it reduce errors?", "Where does it fail?"],
};
const hit = (chunkId: number, tokenCount = 100): ChunkHit => ({
  chunkId,
  sourceId: SOURCE,
  chunkIndex: chunkId,
  headingPath: ["Section", String(chunkId)],
  content: `Text of chunk ${chunkId}.`,
  tokenCount,
  url: "https://example.com/rag",
  title: "RAG",
});
const notes = (...ids: number[]) => ({
  facts: ids.map((chunkId) => ({ claim: `A fact taken from chunk ${chunkId}.`, chunkId })),
  gaps: [],
});

/** Every query finds chunks 11 and 12, so 11 and 12 are what the model sees. */
function fakeTools(found: ChunkHit[] = [hit(11), hit(12)]) {
  return {
    ingest: vi.fn<ResearchTools["ingest"]>(async () => ({ sourceId: SOURCE })),
    search: vi.fn<ResearchTools["search"]>(async (queries) => queries.map(() => found)),
  };
}

function setup(replies: unknown[], tools = fakeTools()) {
  const model = new ScriptedChatModel({ responses: replies.map((r) => JSON.stringify(r)) });
  const usage: unknown[] = [];
  const researcher = createResearcher({
    model,
    summarise: createSummariser(model),
    tools,
    onUsage: async (u) => void usage.push(u),
  });
  return { model, tools, usage, researcher };
}

describe("researcher node (7.2)", () => {
  it("plans, searches with the query + key questions, and cites only chunks it was shown", async () => {
    const { model, tools, researcher } = setup([plan, notes(11, 12)]);

    const out = await researcher({ query: "What is RAG?", url: undefined } as never);

    expect(tools.ingest).not.toHaveBeenCalled();
    expect(tools.search).toHaveBeenCalledWith(["What is RAG?", ...plan.keyQuestions], {
      k: 5,
      sourceIds: undefined, // no URL: the whole corpus
    });
    expect(model.prompts[1]).toContain('<chunk id="11" title="RAG" section="Section > 11">');
    expect(ResearcherOutputSchema.parse(out)).toMatchObject({
      sourceId: null,
      evidence: [{ chunkId: 11 }, { chunkId: 12 }],
      notes: notes(11, 12),
    });
  });

  it("ingests the job's URL and searches only that source", async () => {
    const { tools, researcher } = setup([plan, notes(11)]);

    const out = await researcher({ query: "q?", url: "https://example.com/rag" } as never);

    expect(tools.ingest).toHaveBeenCalledWith("https://example.com/rag");
    expect(tools.search.mock.calls[0]![1]).toEqual({ k: 5, sourceIds: [SOURCE] });
    expect(out.sourceId).toBe(SOURCE);
  });

  it("repairs a citation to a chunk it was not shown", async () => {
    const { model, usage, researcher } = setup([plan, notes(11, 999), notes(11, 12)]);

    const out = await researcher({ query: "q?" } as never);

    expect(model.prompts[2]).toContain(
      "facts.1.chunkId: 999 is not one of the chunks shown (11, 12)",
    );
    expect(out.notes).toEqual(notes(11, 12));
    expect(usage).toEqual([SCRIPTED_USAGE, SCRIPTED_USAGE, SCRIPTED_USAGE]); // plan, notes, repair
  });

  it("fails the job, without retries, if the citation is still wrong after the repair", async () => {
    const { researcher } = setup([plan, notes(999), notes(999)]);
    await expect(researcher({ query: "q?" } as never)).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it("skips the notes LLM call when nothing was found", async () => {
    const { model, researcher } = setup([plan], fakeTools([]));

    const out = await researcher({ query: "q?" } as never);

    expect(model.prompts).toHaveLength(1); // the plan only
    expect(out.notes).toEqual({ facts: [], gaps: plan.keyQuestions });
  });

  it("maps a fetch failure to a job error by its retryable flag", async () => {
    const tools = fakeTools();
    tools.ingest.mockRejectedValueOnce(new FetchSourceError("http_status", "404", false));
    tools.ingest.mockRejectedValueOnce(new FetchSourceError("timeout", "slow", true));
    const { researcher } = setup([plan, plan], tools);
    const input = { query: "q?", url: "https://example.com/x" } as never;

    await expect(researcher(input)).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(researcher(input)).rejects.toBeInstanceOf(RetryableError);
    expect(tools.search).not.toHaveBeenCalled();
  });

  it("runs as a node of the research graph", async () => {
    const { researcher } = setup([plan, notes(12)]);

    const state = await buildResearcherOnlyGraph(researcher).invoke({ query: "What is RAG?" });

    expect(state.plan).toEqual(plan);
    expect(state.notes?.facts).toEqual([{ claim: "A fact taken from chunk 12.", chunkId: 12 }]);
  });
});

describe("selectEvidence", () => {
  it("ranks chunks several queries agree on first (RRF)", () => {
    const chosen = selectEvidence(
      [
        [hit(1), hit(2)],
        [hit(2), hit(3)],
        [hit(2), hit(1)],
      ],
      { maxChunks: 8, maxContextTokens: 10_000 },
    );
    expect(chosen.map((h) => h.chunkId)).toEqual([2, 1, 3]);
  });

  it("keeps to the token budget and the chunk cap, skipping a chunk too big to fit", () => {
    const lists = [[hit(1, 300), hit(2, 800), hit(3, 200), hit(4, 100), hit(5, 100)]];
    expect(
      selectEvidence(lists, { maxChunks: 8, maxContextTokens: 600 }).map((h) => h.chunkId),
    ).toEqual([1, 3, 4]);
    expect(
      selectEvidence(lists, { maxChunks: 2, maxContextTokens: 10_000 }).map((h) => h.chunkId),
    ).toEqual([1, 2]);
  });
});

describe("notesSchemaFor", () => {
  it("accepts shown ids and rejects others", () => {
    const schema = notesSchemaFor([11, 12]);
    expect(schema.safeParse(notes(11, 12)).success).toBe(true);
    expect(schema.safeParse(notes(13)).success).toBe(false);
  });
});
