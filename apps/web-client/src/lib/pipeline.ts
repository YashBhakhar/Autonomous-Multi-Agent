import { AGENT_STEPS, MAX_DRAFTS } from "@repo/shared-types";
import type { Step, Timeline } from "./timeline";

export type TimelineRow =
  { kind: "step"; step: Step } | { kind: "pending"; name: string; iteration: number };

const isAgentStep = (name: string) => (AGENT_STEPS as readonly string[]).includes(name);

// appends the steps still expected; a revision only shows once a critic has failed the draft
export function timelineRows(timeline: Timeline, maxDrafts = MAX_DRAFTS): TimelineRow[] {
  const started: TimelineRow[] = timeline.steps.map((step) => ({ kind: "step", step }));
  if (timeline.outcome || timeline.cached) return started;
  if (!timeline.steps.every((step) => isAgentStep(step.name))) return started;

  const has = (name: string, iteration: number) =>
    timeline.steps.some((step) => step.name === name && step.iteration === iteration);

  const expected: { name: string; iteration: number }[] = [
    { name: "researcher", iteration: 1 },
    { name: "analyst", iteration: 1 },
    { name: "critic", iteration: 1 },
  ];
  for (let draft = 1; draft < maxDrafts; draft++) {
    const critic = timeline.steps.find((s) => s.name === "critic" && s.iteration === draft);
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
      // placeholder step names from older jobs
      return { title: name.charAt(0).toUpperCase() + name.slice(1) };
  }
}
