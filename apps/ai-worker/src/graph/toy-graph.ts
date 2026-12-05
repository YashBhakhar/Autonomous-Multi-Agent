/**
 * Phase 7.1: a toy LangGraph graph, with no LLM, used to learn the moving
 * parts before the real agents (7.2+) reuse them.
 *
 *   START → work ─┬─(count < target)──→ work   (the loop)
 *                 └─(count >= target)─→ finish → END
 *
 * - State is declared with `Annotation`. Each key is a "channel".
 * - `count` and `log` have REDUCERS: a node returns a *change* (`count: 1`,
 *   `log: ["..."]`) and the reducer merges it into the current value.
 *   `target` has no reducer, so a write simply replaces it.
 * - `routeAfterWork` is the conditional edge: a plain function that reads the
 *   state and names the next node.
 */
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";

export const ToyState = Annotation.Root({
  /** How many times `work` should run. No reducer: last write wins. */
  target: Annotation<number>,
  /** How many times `work` has run. Reducer: add the returned delta. */
  count: Annotation<number>({
    reducer: (current, delta) => current + delta,
    default: () => 0,
  }),
  /** One line per node visit, in order. Reducer: append. */
  log: Annotation<string[]>({
    reducer: (current, added) => current.concat(added),
    default: () => [],
  }),
});

export type ToyStateType = typeof ToyState.State;

/** Node 1: does one unit of "work". Returns only the keys it changes. */
function work(state: ToyStateType): Partial<ToyStateType> {
  return { count: 1, log: [`work ${state.count + 1}/${state.target}`] };
}

/** Node 2: runs once, after the loop. */
function finish(state: ToyStateType): Partial<ToyStateType> {
  return { log: [`finish after ${state.count}`] };
}

/** The conditional edge. Runs after every `work`, with the merged state. */
export function routeAfterWork(state: ToyStateType): "work" | "finish" {
  return state.count < state.target ? "work" : "finish";
}

export function buildToyGraph() {
  return (
    new StateGraph(ToyState)
      .addNode("work", work)
      .addNode("finish", finish)
      .addEdge(START, "work")
      // The 2nd argument lists the possible destinations, so the graph can be
      // validated (and drawn) before it runs.
      .addConditionalEdges("work", routeAfterWork, ["work", "finish"])
      .addEdge("finish", END)
      .compile()
  );
}

/**
 * Supersteps a run of `target` loops needs: 1 × `__start__` (START is a real
 * node that writes the input into the state) + `target` × work + 1 × finish.
 * LangGraph throws `GraphRecursionError` when a run needs more than
 * `recursionLimit` supersteps (default 25), so the default allows 23 loops.
 * Measured, not assumed: limits 3/5/10/25 allow 1/3/8/23 loops.
 */
export const stepsNeeded = (target: number) => target + 2;

export async function runToyGraph(target: number, options: { recursionLimit?: number } = {}) {
  if (!Number.isInteger(target) || target < 1) {
    throw new RangeError(`target must be an integer >= 1, got ${target}`);
  }
  return buildToyGraph().invoke({ target }, options);
}
