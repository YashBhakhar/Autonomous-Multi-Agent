/**
 * The research graph.
 *
 *   START → researcher → analyst → critic ─┬─ pass, or MAX_DRAFTS drafts → END
 *                          ▲                │
 *                          └── fail ────────┘   (with the Critic's feedback)
 *
 * Phase 7.4: the critic is real, and the conditional edge after it is the
 * self-correction loop (the 7.1 toy graph's loop, with a real stop condition).
 *
 * The nodes are passed in, not imported: the processor wraps each one with
 * its event/tracing logic (see asStep in processor.ts), and tests pass fakes.
 *
 * Phase 7.6: with a `checkpointer`, LangGraph saves the state after every
 * superstep, keyed by a thread id (we use the job id). A crashed run resumes
 * from the last saved superstep instead of starting over.
 */
import { END, START, StateGraph } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { MAX_DRAFTS } from "../agents/critic.js";
import type { ResearchStateType, ResearchUpdate } from "./research-state.js";
import { ResearchState } from "./research-state.js";

/** What every node is: read the state, return the keys it changes. */
export type ResearchNode = (state: ResearchStateType) => Promise<ResearchUpdate>;

export interface ResearchNodes {
  researcher: ResearchNode;
  analyst: ResearchNode;
  critic: ResearchNode;
}

export interface ResearchGraphOptions {
  /** Where LangGraph saves the state after each superstep (7.6). None = no resume. */
  checkpointer?: BaseCheckpointSaver;
}

export function buildResearchGraph(
  { researcher, analyst, critic }: ResearchNodes,
  { checkpointer }: ResearchGraphOptions = {},
) {
  return new StateGraph(ResearchState)
    .addNode("researcher", researcher)
    .addNode("analyst", analyst)
    .addNode("critic", critic)
    .addEdge(START, "researcher")
    .addEdge("researcher", "analyst")
    .addEdge("analyst", "critic")
    .addConditionalEdges("critic", routeAfterCritic, ["analyst", END])
    .compile({ checkpointer });
}

/**
 * The loop's stop condition. Pure, so it is tested on its own. The cap is
 * checked HERE, in the graph, not left to the model: a critic that never
 * passes a draft still stops after MAX_DRAFTS.
 */
export function routeAfterCritic(state: ResearchStateType): "analyst" | typeof END {
  if (state.critique?.pass) return END;
  if (state.iteration >= MAX_DRAFTS) return END; // accept the best draft, "unverified"
  return "analyst";
}

/**
 * LangGraph's own safety net, set on invoke(): a run may take at most this
 * many supersteps. Our worst case is __start__ (1, see 7.1) + researcher (1) +
 * MAX_DRAFTS × (analyst + critic) = 8. If routeAfterCritic ever had a bug
 * that looped forever, the graph would stop here with a GraphRecursionError
 * instead of burning tokens. Belt (the route) and braces (this limit).
 */
export const RESEARCH_RECURSION_LIMIT = 1 + 1 + 2 * MAX_DRAFTS;

/** START → researcher → END: the Researcher on its own (`verify:research`, 7.2). */
export function buildResearcherOnlyGraph(researcher: ResearchNode) {
  return new StateGraph(ResearchState)
    .addNode("researcher", researcher)
    .addEdge(START, "researcher")
    .addEdge("researcher", END)
    .compile();
}
