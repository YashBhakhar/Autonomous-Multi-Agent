import type { JobEvent } from "@repo/shared-types";
import { describe, expect, it } from "vitest";
import { applyEvent, emptyTimeline } from "./timeline";

const jobId = "3f1c2b8e-9a4d-4c6b-8f2e-1a2b3c4d5e6f";
const at = "2026-11-17T10:00:00.000Z";

const events: { id: number; event: JobEvent }[] = [
  { id: 1, event: { type: "step_started", jobId, at, step: "researcher" } },
  { id: 2, event: { type: "step_completed", jobId, at, step: "researcher", durationMs: 2000 } },
  { id: 3, event: { type: "step_started", jobId, at, step: "analyst" } },
];

const fold = (list: typeof events) => list.reduce(applyEvent, emptyTimeline);

describe("applyEvent", () => {
  it("builds steps in order, with running/done state", () => {
    expect(fold(events).steps).toEqual([
      {
        name: "researcher",
        iteration: 1,
        status: "done",
        durationMs: 2000,
        starts: 1,
        startedAt: at,
      },
      { name: "analyst", iteration: 1, status: "running", starts: 1, startedAt: at },
    ]);
  });

  it("keeps one row when a step starts again (retry / resume), counting the starts", () => {
    const restarted = applyEvent(fold(events), {
      id: 4,
      event: { type: "step_started", jobId, at, step: "analyst" },
    });
    expect(restarted.steps).toEqual([
      {
        name: "researcher",
        iteration: 1,
        status: "done",
        durationMs: 2000,
        starts: 1,
        startedAt: at,
      },
      { name: "analyst", iteration: 1, status: "running", starts: 2, startedAt: at },
    ]);
  });

  it("gives a new PASS of a step its own row (7.4 critic loop), with its own tokens", () => {
    const loop = [
      {
        id: 4,
        event: {
          type: "step_completed",
          jobId,
          at,
          step: "analyst",
          iteration: 1,
          durationMs: 900,
        },
      },
      { id: 5, event: { type: "step_started", jobId, at, step: "critic", iteration: 1 } },
      {
        id: 6,
        event: { type: "step_completed", jobId, at, step: "critic", iteration: 1, durationMs: 800 },
      },
      { id: 7, event: { type: "step_started", jobId, at, step: "analyst", iteration: 2 } },
      {
        id: 8,
        event: {
          type: "llm_usage",
          jobId,
          at,
          step: "analyst",
          iteration: 2,
          model: "m",
          inputTokens: 10,
          outputTokens: 5,
        },
      },
    ] satisfies typeof events;
    const timeline = fold([...events, ...loop]);
    expect(timeline.steps.map((x) => `${x.name}#${x.iteration}:${x.status}:${x.starts}`)).toEqual([
      "researcher#1:done:1",
      "analyst#1:done:1",
      "critic#1:done:1",
      "analyst#2:running:1",
    ]);
    expect(timeline.steps[1]?.tokens).toBeUndefined();
    expect(timeline.steps[3]?.tokens).toEqual({ input: 10, output: 5 });
  });

  it("attaches critic_feedback to the matching critic pass (7.5)", () => {
    const feedback = {
      criterion: "grounded" as const,
      where: "keyFindings[1]",
      problem: "Not in the notes.",
      fix: "Remove it.",
    };
    const timeline = fold([
      ...events,
      { id: 4, event: { type: "step_started", jobId, at, step: "critic", iteration: 1 } },
      {
        id: 5,
        event: {
          type: "critic_feedback",
          jobId,
          at,
          iteration: 1,
          pass: false,
          checks: { cited: true, grounded: false, complete: true },
          feedback: [feedback],
        },
      },
    ]);
    expect(timeline.steps.find((s) => s.name === "critic")?.critique).toEqual({
      pass: false,
      checks: { cited: true, grounded: false, complete: true },
      feedback: [feedback],
    });
    expect(timeline.steps.find((s) => s.name === "analyst")?.critique).toBeUndefined();
  });

  it("doesn't reopen a step that already finished", () => {
    const late = applyEvent(fold(events), {
      id: 4,
      event: { type: "step_started", jobId, at, step: "researcher" },
    });
    expect(late.steps[0]).toEqual({
      name: "researcher",
      iteration: 1,
      status: "done",
      durationMs: 2000,
      starts: 1,
      startedAt: at,
    });
  });

  it("marks the in-progress step as failed when the job fails", () => {
    const failed = applyEvent(fold(events), {
      id: 4,
      event: { type: "failed", jobId, at, error: "boom" },
    });
    expect(failed.steps.map((s) => s.status)).toEqual(["done", "failed"]);
  });

  it("ignores duplicates (same or older id)", () => {
    const once = fold(events);
    const twice = fold([...events, ...events]);
    expect(twice).toEqual(once);
  });

  it("records the outcome", () => {
    const done = applyEvent(fold(events), { id: 4, event: { type: "completed", jobId, at } });
    expect(done.outcome).toEqual({ type: "completed" });

    const failed = applyEvent(fold(events), {
      id: 4,
      event: { type: "failed", jobId, at, error: "boom" },
    });
    expect(failed.outcome).toEqual({ type: "failed", error: "boom" });
  });

  it("records a cache hit (8.1): completed, with no steps and 0 tokens", () => {
    const sourceJobId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const hit = [
      { id: 1, event: { type: "cache_hit", jobId, at, kind: "exact", sourceJobId } },
      { id: 2, event: { type: "completed", jobId, at } },
    ] satisfies typeof events;
    const timeline = fold(hit);
    expect(timeline.cached).toMatchObject({ kind: "exact", sourceJobId });
    expect(timeline.outcome).toEqual({ type: "completed" });
    expect(timeline.steps).toEqual([]);
    expect(timeline.tokens).toEqual({ input: 0, output: 0 });
    expect(fold(events).cached).toBeNull(); // an ordinary run
  });

  it("keeps a semantic hit's similarity and matched question (8.2)", () => {
    const sourceJobId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const hit = [
      {
        id: 1,
        event: {
          type: "cache_hit",
          jobId,
          at,
          kind: "semantic",
          sourceJobId,
          similarity: 0.957,
          matchedQuery: "What is RAG?",
          tokensSaved: 17_563,
        },
      },
      { id: 2, event: { type: "completed", jobId, at } },
    ] satisfies typeof events;
    expect(fold(hit).cached).toEqual({
      kind: "semantic",
      sourceJobId,
      similarity: 0.957,
      matchedQuery: "What is RAG?",
      tokensSaved: 17_563,
    });
  });

  describe("llm_usage (Phase 5.4)", () => {
    const usage = (id: number, inputTokens: number, outputTokens: number) => ({
      id,
      event: {
        type: "llm_usage" as const,
        jobId,
        at,
        step: "researcher",
        model: "openai/gpt-oss-120b",
        inputTokens,
        outputTokens,
      },
    });

    it("starts at zero tokens", () => {
      expect(emptyTimeline.tokens).toEqual({ input: 0, output: 0 });
    });

    it("sums every call (a repair, a retried attempt) into the job and its step", () => {
      const timeline = [usage(4, 300, 400), usage(5, 350, 120)].reduce(applyEvent, fold(events));
      expect(timeline.tokens).toEqual({ input: 650, output: 520 });
      expect(timeline.steps[0]?.tokens).toEqual({ input: 650, output: 520 });
      expect(timeline.steps[1]?.tokens).toBeUndefined(); // analyst made no LLM call
    });

    it("doesn't double count a duplicate delivery of the same event", () => {
      const once = applyEvent(fold(events), usage(4, 300, 400));
      expect(applyEvent(once, usage(4, 300, 400))).toBe(once);
    });
  });
});
