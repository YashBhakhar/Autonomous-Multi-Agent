/**
 * Phase 7.6: resuming the research graph from LangGraph's checkpoints.
 * MemorySaver is LangGraph's in-memory checkpointer: same interface as the
 * PostgresSaver the worker uses, so the resume logic is tested without a DB.
 * (The real crash, a killed process + Postgres, is `pnpm verify:checkpoint`.)
 */
import { MemorySaver } from "@langchain/langgraph";
import type { Critique, Report } from "@repo/shared-types";
import { describe, expect, it } from "vitest";
import { MAX_DRAFTS } from "../agents/critic.js";
import { RESEARCH_RECURSION_LIMIT, buildResearchGraph } from "./research-graph.js";
import type { ResearchNode } from "./research-graph.js";

const report = (n: number) => ({ summary: `draft ${n}` }) as unknown as Report;
const critique = (pass: boolean) =>
  ({ pass, checks: { cited: true, grounded: pass, complete: true }, feedback: [] }) as Critique;

/** Fake nodes that count their calls; `crashAt` makes analyst #n throw ONCE. */
function nodes({ crashAt, passAt }: { crashAt: number; passAt: number }) {
  const calls = { researcher: 0, analyst: 0, critic: 0 };
  let crashed = false;
  const researcher: ResearchNode = async () => {
    calls.researcher++;
    return { notes: { facts: [], gaps: [] }, evidence: [], sourceId: null };
  };
  const analyst: ResearchNode = async (state) => {
    calls.analyst++;
    const iteration = state.iteration + 1;
    if (iteration === crashAt && !crashed) {
      crashed = true;
      throw new Error(`worker died during analyst #${iteration}`);
    }
    return { report: report(iteration), iteration };
  };
  const critic: ResearchNode = async (state) => {
    calls.critic++;
    const c = critique(state.iteration >= passAt);
    return {
      critique: c,
      reviews: [{ iteration: state.iteration, report: state.report!, critique: c }],
    };
  };
  return { calls, graph: { researcher, analyst, critic } };
}

const configFor = (threadId: string) => ({
  configurable: { thread_id: threadId },
  recursionLimit: RESEARCH_RECURSION_LIMIT,
  durability: "sync" as const,
});

describe("LangGraph checkpointing (7.6)", () => {
  it("a crash in the analyst resumes AT the analyst: the researcher is not run again", async () => {
    const checkpointer = new MemorySaver();
    const { calls, graph: n } = nodes({ crashAt: 1, passAt: 1 });
    const graph = buildResearchGraph(n, { checkpointer });
    const config = configFor("job-1");

    await expect(graph.invoke({ query: "q" }, config)).rejects.toThrow(/analyst #1/);

    // What the next worker sees: the researcher's output is saved, and the
    // next node to run is the analyst.
    const saved = await graph.getState(config);
    expect(saved.createdAt).toBeDefined();
    expect(saved.next).toEqual(["analyst"]);
    expect(saved.values.notes).toEqual({ facts: [], gaps: [] });

    const final = await graph.invoke(null, config); // null = carry on
    expect(calls).toEqual({ researcher: 1, analyst: 2, critic: 1 });
    expect(final.report).toEqual(report(1));
    expect((await graph.getState(config)).next).toEqual([]); // reached END
  });

  it("a crash mid-LOOP resumes at analyst #2, with draft 1's review kept", async () => {
    const checkpointer = new MemorySaver();
    const { calls, graph: n } = nodes({ crashAt: 2, passAt: 2 });
    const graph = buildResearchGraph(n, { checkpointer });
    const config = configFor("job-2");

    await expect(graph.invoke({ query: "q" }, config)).rejects.toThrow(/analyst #2/);
    const saved = await graph.getState(config);
    expect(saved.next).toEqual(["analyst"]);
    expect(saved.values.iteration).toBe(1); // the loop counter is part of the state

    const final = await graph.invoke(null, config);
    expect(calls).toEqual({ researcher: 1, analyst: 3, critic: 2 });
    // The reviews reducer did NOT double-append draft 1's review on the resume.
    expect(final.reviews.map((r) => r.iteration)).toEqual([1, 2]);
  });

  it("the recursion limit still caps a resumed run", async () => {
    const checkpointer = new MemorySaver();
    const { calls, graph: n } = nodes({ crashAt: 2, passAt: Infinity }); // never passes
    const graph = buildResearchGraph(n, { checkpointer });
    const config = configFor("job-3");

    await expect(graph.invoke({ query: "q" }, config)).rejects.toThrow();
    const final = await graph.invoke(null, config);
    expect(final.iteration).toBe(MAX_DRAFTS);
    expect(calls.critic).toBe(MAX_DRAFTS);
  });

  it("a thread with no checkpoint has no createdAt (= a fresh job)", async () => {
    const graph = buildResearchGraph(nodes({ crashAt: 0, passAt: 1 }).graph, {
      checkpointer: new MemorySaver(),
    });
    const saved = await graph.getState(configFor("never-run"));
    expect(saved.createdAt).toBeUndefined();
    expect(saved.next).toEqual([]);
  });

  it("passing the input again on a resume would START OVER (why the processor passes null)", async () => {
    const checkpointer = new MemorySaver();
    const { calls, graph: n } = nodes({ crashAt: 1, passAt: 1 });
    const graph = buildResearchGraph(n, { checkpointer });
    const config = configFor("job-4");

    await expect(graph.invoke({ query: "q" }, config)).rejects.toThrow();
    await graph.invoke({ query: "q" }, config);
    expect(calls.researcher).toBe(2); // the researcher ran again: work (and tokens) wasted
  });

  it("deleteThread forgets a finished job", async () => {
    const checkpointer = new MemorySaver();
    const graph = buildResearchGraph(nodes({ crashAt: 0, passAt: 1 }).graph, { checkpointer });
    const config = configFor("job-5");
    await graph.invoke({ query: "q" }, config);
    await checkpointer.deleteThread("job-5");
    expect((await graph.getState(config)).createdAt).toBeUndefined();
  });
});
