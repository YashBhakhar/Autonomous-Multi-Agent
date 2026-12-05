import { END, START, StateGraph } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { MAX_DRAFTS } from "../agents/critic.js";
import type { ResearchStateType, ResearchUpdate } from "./research-state.js";
import { ResearchState } from "./research-state.js";

export type ResearchNode = (state: ResearchStateType) => Promise<ResearchUpdate>;

export interface ResearchNodes {
  researcher: ResearchNode;
  analyst: ResearchNode;
  critic: ResearchNode;
}

export interface ResearchGraphOptions {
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

// the cap lives in the graph, so a critic that never passes still stops
export function routeAfterCritic(state: ResearchStateType): "analyst" | typeof END {
  if (state.critique?.pass) return END;
  if (state.iteration >= MAX_DRAFTS) return END;
  return "analyst";
}

// backstop in case routeAfterCritic ever loops: __start__ + researcher + MAX_DRAFTS × (analyst + critic)
export const RESEARCH_RECURSION_LIMIT = 1 + 1 + 2 * MAX_DRAFTS;

export function buildResearcherOnlyGraph(researcher: ResearchNode) {
  return new StateGraph(ResearchState)
    .addNode("researcher", researcher)
    .addEdge(START, "researcher")
    .addEdge("researcher", END)
    .compile();
}
