/**
 * The shared state of the research graph (Phase 7). Every agent node reads it
 * and returns the keys it changes, as in the 7.1 toy graph.
 *
 * Most keys have no reducer: one node writes them, and "last write wins" is
 * right (the Analyst's second draft REPLACES the first as `report`).
 * `reviews` has a concat reducer: it ACCUMULATES one entry per Critic pass,
 * so the processor can pick the best draft at the end (7.4).
 */
import { Annotation } from "@langchain/langgraph";
import type { Critique, Evidence, Report, ResearchNotes, Summary } from "@repo/shared-types";

/** One pass of the Critic: the draft it reviewed, and what it said. */
export interface ReviewEntry {
  iteration: number;
  report: Report;
  critique: Critique;
}

export const ResearchState = Annotation.Root({
  // --- Input (from the jobs row) ---
  query: Annotation<string>,
  /** The page the user asked us to read, if any. */
  url: Annotation<string | undefined>,

  // --- Written by the Researcher (7.2) ---
  /** Topic, restated goal and 3–5 key questions (the 5.2 Summary). */
  plan: Annotation<Summary | undefined>,
  /** The ingested source when `url` was given; search was limited to it. */
  sourceId: Annotation<string | null | undefined>,
  /** The chunks shown to the model, best first. Facts may only cite these. */
  evidence: Annotation<Evidence[] | undefined>,
  notes: Annotation<ResearchNotes | undefined>,

  // --- Written by the Analyst (7.3, revised in the 7.4 loop) ---
  /** The LATEST draft. The processor stores the best one (see chooseFinal). */
  report: Annotation<Report | undefined>,
  /** Which draft `report` is: 1 = first draft, 2 = first revision... 0 before the Analyst. */
  iteration: Annotation<number>({ reducer: (_old, next) => next, default: () => 0 }),

  // --- Written by the Critic (7.4) ---
  /** The review of the latest draft. The Analyst reads its feedback to revise. */
  critique: Annotation<Critique | undefined>,
  /** Every review so far, in order (appended, never replaced). */
  reviews: Annotation<ReviewEntry[]>({
    reducer: (all, added) => all.concat(added),
    default: () => [],
  }),
});

export type ResearchStateType = typeof ResearchState.State;
export type ResearchUpdate = typeof ResearchState.Update;
