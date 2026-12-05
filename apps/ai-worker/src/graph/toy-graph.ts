// minimal graph with no llm, handy for checking langgraph behaviour
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";

export const ToyState = Annotation.Root({
  target: Annotation<number>,
  count: Annotation<number>({
    reducer: (current, delta) => current + delta,
    default: () => 0,
  }),
  log: Annotation<string[]>({
    reducer: (current, added) => current.concat(added),
    default: () => [],
  }),
});

export type ToyStateType = typeof ToyState.State;

function work(state: ToyStateType): Partial<ToyStateType> {
  return { count: 1, log: [`work ${state.count + 1}/${state.target}`] };
}

function finish(state: ToyStateType): Partial<ToyStateType> {
  return { log: [`finish after ${state.count}`] };
}

export function routeAfterWork(state: ToyStateType): "work" | "finish" {
  return state.count < state.target ? "work" : "finish";
}

export function buildToyGraph() {
  return new StateGraph(ToyState)
    .addNode("work", work)
    .addNode("finish", finish)
    .addEdge(START, "work")
    .addConditionalEdges("work", routeAfterWork, ["work", "finish"])
    .addEdge("finish", END)
    .compile();
}

// __start__ is a real node, so a run takes target + 2 supersteps (default recursionLimit 25 allows 23 loops)
export const stepsNeeded = (target: number) => target + 2;

export async function runToyGraph(target: number, options: { recursionLimit?: number } = {}) {
  if (!Number.isInteger(target) || target < 1) {
    throw new RangeError(`target must be an integer >= 1, got ${target}`);
  }
  return buildToyGraph().invoke({ target }, options);
}
