/**
 * Phase 7.1 check: runs the toy LangGraph graph and shows each step.
 *
 *   pnpm verify:graph        # N = 3
 *   pnpm verify:graph 5      # your own N (1–23 fits the default limit)
 *
 * Checks that the graph loops exactly N times and stops, and that a recursion
 * limit one step too small is enforced. Exits non-zero on any failure.
 * No database, queue, network or LLM.
 */
import { GraphRecursionError } from "@langchain/langgraph";
import { buildToyGraph, runToyGraph, stepsNeeded } from "./graph/toy-graph.js";

const arg = process.argv.slice(2).find((a) => a !== "--");
const n = arg === undefined ? 3 : Number(arg);
if (!Number.isInteger(n) || n < 1) {
  console.error(`N must be an integer >= 1, got "${arg}"`);
  process.exit(2);
}

let failures = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${msg}`);
};

const graph = buildToyGraph();

console.log("Graph (Mermaid):\n");
console.log((await graph.getGraphAsync()).drawMermaid());

console.log(`Run with target = ${n}. What each node RETURNED (before reducers):`);
let step = 0;
for await (const update of await graph.stream({ target: n }, { streamMode: "updates" })) {
  console.log(`  step ${++step}: ${JSON.stringify(update)}`);
}

const final = await runToyGraph(n);
console.log(`\nFinal state (after reducers): ${JSON.stringify(final)}\n`);

check(final.count === n, `work ran exactly ${n} time(s) (count = ${final.count})`);
check(final.log.filter((l) => l.startsWith("work")).length === n, `log has ${n} work line(s)`);
check(final.log.at(-1) === `finish after ${n}`, `stopped via finish → END`);

try {
  await runToyGraph(n, { recursionLimit: stepsNeeded(n) - 1 });
  check(false, `recursionLimit ${stepsNeeded(n) - 1} should have thrown`);
} catch (err) {
  check(
    err instanceof GraphRecursionError,
    `recursionLimit ${stepsNeeded(n) - 1} (one below the ${stepsNeeded(n)} steps needed) throws GraphRecursionError`,
  );
}

console.log(failures === 0 ? "\nOK" : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
