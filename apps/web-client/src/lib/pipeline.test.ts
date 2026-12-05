import type { JobEvent } from "@repo/shared-types";
import { describe, expect, it } from "vitest";
import { describeStep, timelineRows } from "./pipeline";
import type { TimelineRow } from "./pipeline";
import { reconnectDelayMs } from "./reconnect";
import { applyEvent, emptyTimeline } from "./timeline";

const jobId = "3f1c2b8e-9a4d-4c6b-8f2e-1a2b3c4d5e6f";
const at = "2026-11-24T10:00:00.000Z";
const checks = { cited: true, grounded: false, complete: true };

/** Folds events (ids 1, 2, …) into a timeline. */
const fold = (events: JobEvent[]) =>
  events.reduce((t, event, i) => applyEvent(t, { id: i + 1, event }), emptyTimeline);

const started = (step: string, iteration?: number): JobEvent => ({
  type: "step_started",
  jobId,
  at,
  step,
  iteration,
});
const done = (step: string, iteration?: number): JobEvent => ({
  type: "step_completed",
  jobId,
  at,
  step,
  iteration,
  durationMs: 1000,
});
const verdict = (iteration: number, pass: boolean): JobEvent => ({
  type: "critic_feedback",
  jobId,
  at,
  iteration,
  pass,
  checks,
  feedback: pass
    ? []
    : [{ criterion: "grounded", where: "finding 2", problem: "not in the notes", fix: "drop it" }],
});

/** "researcher:done analyst#1:pending …" — easy to read in a failure. */
const shape = (rows: TimelineRow[]) =>
  rows
    .map((r) =>
      r.kind === "step"
        ? `${r.step.name}#${r.step.iteration}:${r.step.status}`
        : `${r.name}#${r.iteration}:pending`,
    )
    .join(" ");

describe("timelineRows", () => {
  it("shows the whole plan before anything has started", () => {
    expect(shape(timelineRows(emptyTimeline))).toBe(
      "researcher#1:pending analyst#1:pending critic#1:pending",
    );
  });

  it("keeps the steps still to come after the running one", () => {
    const t = fold([started("researcher"), done("researcher"), started("analyst", 1)]);
    expect(shape(timelineRows(t))).toBe("researcher#1:done analyst#1:running critic#1:pending");
  });

  it("projects a revision only once the Critic failed the draft", () => {
    const reviewing = fold([
      started("researcher"),
      done("researcher"),
      started("analyst", 1),
      done("analyst", 1),
      started("critic", 1),
      done("critic", 1),
    ]);
    // Done, but the verdict hasn't arrived: nothing more is certain.
    expect(shape(timelineRows(reviewing))).toBe("researcher#1:done analyst#1:done critic#1:done");

    const failedDraft = applyEvent(reviewing, { id: 7, event: verdict(1, false) });
    expect(shape(timelineRows(failedDraft))).toBe(
      "researcher#1:done analyst#1:done critic#1:done analyst#2:pending critic#2:pending",
    );

    const passed = applyEvent(reviewing, { id: 7, event: verdict(1, true) });
    expect(shape(timelineRows(passed))).toBe("researcher#1:done analyst#1:done critic#1:done");
  });

  it("never projects past the draft cap", () => {
    const events: JobEvent[] = [started("researcher"), done("researcher")];
    for (const n of [1, 2]) {
      events.push(started("analyst", n), done("analyst", n), started("critic", n));
      events.push(done("critic", n), verdict(n, false));
    }
    const t = fold(events);
    expect(shape(timelineRows(t, 2))).not.toContain("#3");
    expect(shape(timelineRows(t, 3))).toContain("analyst#3:pending critic#3:pending");
  });

  it("shows no plan once the job is over, or for a cache hit", () => {
    const failed = fold([started("researcher"), { type: "failed", jobId, at, error: "boom" }]);
    expect(shape(timelineRows(failed))).toBe("researcher#1:failed");

    const cached = fold([
      { type: "cache_hit", jobId, at, kind: "exact", sourceJobId: jobId },
      { type: "completed", jobId, at },
    ]);
    expect(timelineRows(cached)).toEqual([]);
  });

  it("doesn't invent agents for the old fake steps (Phase 3)", () => {
    expect(shape(timelineRows(fold([started("fetch")])))).toBe("fetch#1:running");
  });
});

describe("describeStep", () => {
  it("names revisions and reviews by pass", () => {
    expect(describeStep("analyst", 1).title).toBe("Analyst");
    expect(describeStep("analyst", 2).title).toBe("Analyst · revision 1");
    expect(describeStep("analyst", 2).detail).toContain("draft 2 of up to 3");
    expect(describeStep("critic", 3).title).toBe("Critic · review 3");
    expect(describeStep("fetch", 1)).toEqual({ title: "Fetch" });
  });
});

describe("reconnectDelayMs", () => {
  it("doubles from 1 s, capped at 30 s (random = 1: the top of each range)", () => {
    const top = [1, 2, 3, 4, 5, 6, 7].map((n) => reconnectDelayMs(n, () => 1));
    expect(top).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it("is never below half the base: jitter spreads clients without a zero wait", () => {
    expect(reconnectDelayMs(1, () => 0)).toBe(500);
    expect(reconnectDelayMs(4, () => 0)).toBe(4000);
    expect(reconnectDelayMs(4, () => 0.5)).toBe(6000);
  });
});

describe("applyEvent startedAt", () => {
  it("records the latest start, so a retried step's timer restarts", () => {
    const later = "2026-11-24T10:01:00.000Z";
    const t = fold([started("researcher"), { ...started("researcher"), at: later }]);
    expect(t.steps[0]).toMatchObject({ starts: 2, startedAt: later });
  });
});
