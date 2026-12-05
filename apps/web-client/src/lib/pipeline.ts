import { AGENT_STEPS, MAX_DRAFTS } from "@repo/shared-types";
import type { Step, Timeline } from "./timeline";

/**
 * Phase 9.2: one row of the vertical timeline. Either a step that has
 * started (from the events), or one that is still to come.
 */
export type TimelineRow =
  { kind: "step"; step: Step } | { kind: "pending"; name: string; iteration: number };

const isAgentStep = (name: string) => (AGENT_STEPS as readonly string[]).includes(name);

/**
 * The rows to show: the steps the events reported, followed by the steps
 * still EXPECTED, so a reader sees the whole plan from the first second
 * ("Researcher → Analyst → Critic"), not just what has happened so far.
 *
 * The expected path is the graph's (apps/ai-worker/src/graph):
 *   researcher → analyst #1 → critic #1 → (critic #k failed the draft and
 *   k < MAX_DRAFTS) → analyst #k+1 → critic #k+1 → …
 * We only project what is CERTAIN: a revision appears once the Critic's
 * feedback says the draft failed, never before (most drafts pass).
 *
 * No projection when there is nothing to come: the job ended, was answered
 * from the cache, or ran the old fake steps (Phase 3) whose names aren't agents.
 */
export function timelineRows(timeline: Timeline, maxDrafts = MAX_DRAFTS): TimelineRow[] {
  const started: TimelineRow[] = timeline.steps.map((step) => ({ kind: "step", step }));
  if (timeline.outcome || timeline.cached) return started;
  if (!timeline.steps.every((step) => isAgentStep(step.name))) return started;

  const has = (name: string, iteration: number) =>
    timeline.steps.some((step) => step.name === name && step.iteration === iteration);

  // The certain path, in order.
  const expected: { name: string; iteration: number }[] = [
    { name: "researcher", iteration: 1 },
    { name: "analyst", iteration: 1 },
    { name: "critic", iteration: 1 },
  ];
  for (let draft = 1; draft < maxDrafts; draft++) {
    const critic = timeline.steps.find((s) => s.name === "critic" && s.iteration === draft);
    // Not reviewed yet, or the review passed (or its feedback hasn't arrived):
    // nothing more is certain.
    if (!critic?.critique || critic.critique.pass) break;
    expected.push(
      { name: "analyst", iteration: draft + 1 },
      { name: "critic", iteration: draft + 1 },
    );
  }

  const pending: TimelineRow[] = expected
    .filter(({ name, iteration }) => !has(name, iteration))
    .map(({ name, iteration }) => ({ kind: "pending", name, iteration }));
  return [...started, ...pending];
}

/** What each agent does, in words a non-technical reader understands. */
export function describeStep(name: string, iteration: number): { title: string; detail?: string } {
  switch (name) {
    case "researcher":
      return {
        title: "Researcher",
        detail: "Reads the sources and collects facts, each one tied to the passage it came from.",
      };
    case "analyst":
      return iteration === 1
        ? { title: "Analyst", detail: "Writes the report from the facts." }
        : {
            title: `Analyst · revision ${iteration - 1}`,
            detail: `Rewrites the report using the Critic's feedback (draft ${iteration} of up to ${MAX_DRAFTS}).`,
          };
    case "critic":
      return {
        title: iteration === 1 ? "Critic" : `Critic · review ${iteration}`,
        detail: "Checks that every claim is backed by the facts and cited.",
      };
    default:
      // The fake steps of Phase 3 (older jobs).
      return { title: name.charAt(0).toUpperCase() + name.slice(1) };
  }
}
