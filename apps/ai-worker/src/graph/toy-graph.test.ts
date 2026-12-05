import { GraphRecursionError } from "@langchain/langgraph";
import { describe, expect, it } from "vitest";
import { buildToyGraph, routeAfterWork, runToyGraph, stepsNeeded } from "./toy-graph.js";

describe("toy graph (7.1)", () => {
  it.each([1, 3, 5])("loops exactly %i times, then stops", async (n) => {
    const state = await runToyGraph(n);

    expect(state.count).toBe(n);
    expect(state.log).toHaveLength(n + 1);
    expect(state.log.at(-1)).toBe(`finish after ${n}`);
    expect(state.log.slice(0, n)).toEqual(
      Array.from({ length: n }, (_, i) => `work ${i + 1}/${n}`),
    );
  });

  it("routes on the counter", () => {
    expect(routeAfterWork({ target: 3, count: 2, log: [] })).toBe("work");
    expect(routeAfterWork({ target: 3, count: 3, log: [] })).toBe("finish");
  });

  it("reducers merge node updates instead of replacing them", async () => {
    // Streaming "updates" shows what each node RETURNED (the delta), not the
    // merged state: work always returns count 1, yet the final count is 3.
    const updates: unknown[] = [];
    for await (const chunk of await buildToyGraph().stream(
      { target: 3 },
      { streamMode: "updates" },
    )) {
      updates.push(chunk);
    }
    expect(updates).toEqual([
      { work: { count: 1, log: ["work 1/3"] } },
      { work: { count: 1, log: ["work 2/3"] } },
      { work: { count: 1, log: ["work 3/3"] } },
      { finish: { log: ["finish after 3"] } },
    ]);
  });

  it("runs when the recursion limit equals the steps needed", async () => {
    const state = await runToyGraph(4, { recursionLimit: stepsNeeded(4) });
    expect(state.count).toBe(4);
  });

  it("throws GraphRecursionError one step below that", async () => {
    await expect(runToyGraph(4, { recursionLimit: stepsNeeded(4) - 1 })).rejects.toBeInstanceOf(
      GraphRecursionError,
    );
  });

  it("the default limit (25) stops a runaway loop", async () => {
    // __start__ + 24 work + finish = 26 steps > 25: a bug like a counter that
    // never reaches its target is cut off instead of looping (and spending)
    // forever.
    await expect(runToyGraph(24)).rejects.toBeInstanceOf(GraphRecursionError);
    await expect(runToyGraph(23)).resolves.toMatchObject({ count: 23 });
  });

  it("rejects a target below 1", async () => {
    await expect(runToyGraph(0)).rejects.toBeInstanceOf(RangeError);
  });
});
