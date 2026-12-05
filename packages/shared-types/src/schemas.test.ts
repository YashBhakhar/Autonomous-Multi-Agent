import { describe, expect, it } from "vitest";

import {
  CritiqueDraftSchema,
  JobEventMessageSchema,
  JobEventSchema,
  JobInputSchema,
  JobStatusSchema,
  ReportDraftSchema,
  ReportSchema,
  ResearchNotesSchema,
  ResearcherOutputSchema,
  isTerminalEvent,
  jobEventsChannel,
} from "./index.js";

const jobId = "3f1c2b8e-9a4d-4c6b-8f2e-1a2b3c4d5e6f";
const at = "2026-11-16T10:00:00.000Z";

describe("JobInputSchema", () => {
  it("accepts a query with an optional https URL", () => {
    const result = JobInputSchema.safeParse({
      query: "  pgvector HNSW vs IVFFlat  ",
      url: "https://example.com/article",
    });
    expect(result.success).toBe(true);
    // .trim() is a transform: the parsed value is cleaned, not just checked.
    expect(result.data?.query).toBe("pgvector HNSW vs IVFFlat");
  });

  it("accepts a query without a URL", () => {
    expect(JobInputSchema.safeParse({ query: "What is RAG?" }).success).toBe(true);
  });

  it("rejects a too-short query", () => {
    const result = JobInputSchema.safeParse({ query: "  a " });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["query"]);
  });

  it("rejects non-http(s) URLs", () => {
    for (const url of [
      "ftp://example.com",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect(JobInputSchema.safeParse({ query: "valid query", url }).success).toBe(false);
    }
  });
});

describe("JobStatusSchema", () => {
  it("accepts known statuses and rejects anything else", () => {
    expect(JobStatusSchema.safeParse("running").success).toBe(true);
    expect(JobStatusSchema.safeParse("paused").success).toBe(false);
  });
});

describe("JobEventSchema (discriminated union)", () => {
  it("parses each event type", () => {
    const events = [
      { type: "step_started", jobId, at, step: "fetch" },
      { type: "step_completed", jobId, at, step: "fetch", durationMs: 1200 },
      { type: "completed", jobId, at },
      { type: "failed", jobId, at, error: "Provider timeout" },
    ];
    for (const event of events) {
      expect(JobEventSchema.safeParse(event).success).toBe(true);
    }
  });

  it("rejects an event missing a field required by its type", () => {
    // "failed" requires `error`.
    expect(JobEventSchema.safeParse({ type: "failed", jobId, at }).success).toBe(false);
  });

  it("accepts an llm_usage event, and rejects negative or fractional token counts", () => {
    const usage = {
      type: "llm_usage",
      jobId,
      at,
      step: "researcher",
      model: "openai/gpt-oss-120b",
      inputTokens: 378,
      outputTokens: 419,
    };
    expect(JobEventSchema.safeParse(usage).success).toBe(true);
    expect(JobEventSchema.safeParse({ ...usage, inputTokens: -1 }).success).toBe(false);
    expect(JobEventSchema.safeParse({ ...usage, outputTokens: 1.5 }).success).toBe(false);
    expect(isTerminalEvent(JobEventSchema.parse(usage))).toBe(false);
  });

  it("rejects an unknown event type", () => {
    expect(JobEventSchema.safeParse({ type: "exploded", jobId, at }).success).toBe(false);
  });

  it("rejects a bad jobId or timestamp", () => {
    expect(JobEventSchema.safeParse({ type: "completed", jobId: "123", at }).success).toBe(false);
    expect(JobEventSchema.safeParse({ type: "completed", jobId, at: "yesterday" }).success).toBe(
      false,
    );
  });

  it("narrows the type after checking `type`", () => {
    const event = JobEventSchema.parse({ type: "failed", jobId, at, error: "boom" });
    if (event.type === "failed") {
      // TypeScript knows `error` exists here. Outside this branch it would not compile.
      expect(event.error).toBe("boom");
    }
    expect(isTerminalEvent(event)).toBe(true);
  });
});

describe("progress channel + message", () => {
  it("names the per-job channel", () => {
    expect(jobEventsChannel(jobId)).toBe(`job:${jobId}:events`);
  });

  it("round-trips a message through JSON, as Redis pub/sub does", () => {
    const message = { id: 42, event: { type: "completed", jobId, at } };
    const parsed = JobEventMessageSchema.parse(JSON.parse(JSON.stringify(message)));
    expect(parsed).toEqual(message);
  });

  it("rejects a message without a positive integer id", () => {
    const event = { type: "completed", jobId, at };
    expect(JobEventMessageSchema.safeParse({ event }).success).toBe(false);
    expect(JobEventMessageSchema.safeParse({ id: 0, event }).success).toBe(false);
  });
});

describe("ReportSchema (7.3)", () => {
  const citation = (chunkId: number) => ({
    chunkId,
    url: "https://example.com/a",
    title: "A",
    section: "Intro",
  });
  const report = (citedId: number) => ({
    summary: "RAG grounds answers in retrieved text, but it does not remove every error.",
    keyFindings: [{ text: "RAG retrieves documents before it answers.", citations: [citedId] }],
    opportunities: [],
    risks: [],
    citations: [citation(7)],
  });

  it("accepts findings whose ids resolve to a citation", () => {
    expect(ReportSchema.safeParse(report(7)).success).toBe(true);
  });

  it("rejects a finding citing an id with no citation entry, at its path", () => {
    const result = ReportSchema.safeParse(report(8));
    expect(result.error?.issues[0]).toMatchObject({
      path: ["keyFindings", 0, "citations", 0],
      message: "chunk 8 has no entry in citations",
    });
  });

  it("allows a stored report with no findings, but a draft needs at least one", () => {
    const empty = { ...report(7), keyFindings: [] };
    expect(ReportSchema.safeParse(empty).success).toBe(true);
    expect(ReportDraftSchema.safeParse(empty).success).toBe(false);
  });

  it("rejects the pre-7.3 placeholder shape", () => {
    expect(ReportSchema.safeParse({ summary: "ok" }).success).toBe(false);
  });
});

describe("ResearcherOutputSchema (7.2)", () => {
  const evidence = (chunkId: number) => ({
    chunkId,
    sourceId: jobId,
    url: "https://example.com/a",
    title: "A",
    headingPath: ["Intro"],
    tokenCount: 120,
  });
  const output = (citedId: number) => ({
    plan: {
      topic: "RAG",
      summary: "What retrieval-augmented generation is and where it falls short.",
      keyQuestions: ["What is RAG?", "Why does it help?", "Where does it fail?"],
    },
    sourceId: null,
    evidence: [evidence(7), evidence(9)],
    notes: {
      facts: [{ claim: "RAG retrieves documents before generating.", chunkId: citedId }],
      gaps: [],
    },
  });

  it("accepts facts that cite a chunk in evidence", () => {
    expect(ResearcherOutputSchema.safeParse(output(9)).success).toBe(true);
  });

  it("rejects a fact citing a chunk that is not in evidence, at its path", () => {
    const result = ResearcherOutputSchema.safeParse(output(42));
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]).toMatchObject({
      path: ["notes", "facts", 0, "chunkId"],
      message: "chunk 42 is not in evidence",
    });
  });

  it("rejects a non-integer chunk id and more than 12 facts", () => {
    const fact = { claim: "A sufficiently long claim.", chunkId: 1.5 };
    expect(ResearchNotesSchema.safeParse({ facts: [fact], gaps: [] }).success).toBe(false);
    const many = Array.from({ length: 13 }, () => ({ ...fact, chunkId: 1 }));
    expect(ResearchNotesSchema.safeParse({ facts: many, gaps: [] }).success).toBe(false);
  });
});

describe("Critic schemas (7.4)", () => {
  const item = (criterion: "grounded" | "complete") => ({
    criterion,
    where: "keyFindings[0]",
    problem: "Says more than the note does.",
    fix: "Only state what the note says.",
  });

  it("accepts verdicts that agree with the feedback", () => {
    expect(
      CritiqueDraftSchema.safeParse({ feedback: [], grounded: true, complete: true }).success,
    ).toBe(true);
    expect(
      CritiqueDraftSchema.safeParse({
        feedback: [item("grounded")],
        grounded: false,
        complete: true,
      }).success,
    ).toBe(true);
  });

  it("rejects a fail with nothing to fix, and a pass with complaints", () => {
    expect(
      CritiqueDraftSchema.safeParse({ feedback: [], grounded: false, complete: true }).success,
    ).toBe(false);
    expect(
      CritiqueDraftSchema.safeParse({
        feedback: [item("complete")],
        grounded: true,
        complete: true,
      }).success,
    ).toBe(false);
  });

  it("step events carry an optional iteration (absent = 1, before 7.4)", () => {
    const base = { jobId: "3f1c2b8e-9a4d-4c6b-8f2e-1a2b3c4d5e6f", at: "2026-11-23T10:00:00.000Z" };
    expect(
      JobEventSchema.safeParse({ ...base, type: "step_started", step: "analyst", iteration: 2 })
        .success,
    ).toBe(true);
    expect(
      JobEventSchema.safeParse({ ...base, type: "step_started", step: "analyst" }).success,
    ).toBe(true);
    expect(
      JobEventSchema.safeParse({ ...base, type: "step_started", step: "analyst", iteration: 0 })
        .success,
    ).toBe(false);
  });

  it("a report may carry how its review ended", () => {
    const report = {
      summary: "A short but complete summary of what the sources say about this.",
      keyFindings: [],
      opportunities: [],
      risks: [],
      citations: [],
    };
    expect(ReportSchema.safeParse(report).success).toBe(true);
    const review = {
      verdict: "unverified",
      drafts: 3,
      chosenDraft: 2,
      openIssues: [item("complete")],
    };
    expect(ReportSchema.safeParse({ ...report, review }).success).toBe(true);
    expect(
      ReportSchema.safeParse({ ...report, review: { ...review, verdict: "maybe" } }).success,
    ).toBe(false);
  });
});

describe("critic_feedback event (7.5)", () => {
  const base = { jobId: "3f1c2b8e-9a4d-4c6b-8f2e-1a2b3c4d5e6f", at: "2026-11-23T10:00:00.000Z" };
  const event = {
    ...base,
    type: "critic_feedback",
    iteration: 2,
    pass: false,
    checks: { cited: true, grounded: false, complete: true },
    feedback: [
      { criterion: "grounded", where: "risks[0]", problem: "Not in the notes.", fix: "Remove it." },
    ],
  };

  it("accepts the Critic's verdict for one pass", () => {
    expect(JobEventSchema.safeParse(event).success).toBe(true);
  });

  it("requires the iteration (which draft it judged)", () => {
    const { iteration: _iteration, ...noIteration } = event;
    expect(JobEventSchema.safeParse(noIteration).success).toBe(false);
  });
});
