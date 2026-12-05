import { Annotation } from "@langchain/langgraph";
import type { Critique, Evidence, Report, ResearchNotes, Summary } from "@repo/shared-types";

export interface ReviewEntry {
  iteration: number;
  report: Report;
  critique: Critique;
}

export const ResearchState = Annotation.Root({
  query: Annotation<string>,
  url: Annotation<string | undefined>,

  plan: Annotation<Summary | undefined>,
  sourceId: Annotation<string | null | undefined>,
  evidence: Annotation<Evidence[] | undefined>,
  notes: Annotation<ResearchNotes | undefined>,

  // latest draft; chooseFinal picks the one to store
  report: Annotation<Report | undefined>,
  iteration: Annotation<number>({ reducer: (_old, next) => next, default: () => 0 }),

  critique: Annotation<Critique | undefined>,
  reviews: Annotation<ReviewEntry[]>({
    reducer: (all, added) => all.concat(added),
    default: () => [],
  }),
});

export type ResearchStateType = typeof ResearchState.State;
export type ResearchUpdate = typeof ResearchState.Update;
