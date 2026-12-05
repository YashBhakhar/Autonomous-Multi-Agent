/**
 * Manual fault injection (Phase 5.5): runs the fake Groq API on a fixed port.
 *
 *   pnpm fake:llm                                    → http://localhost:4010
 *   in .env: GROQ_BASE_URL=http://localhost:4010     then restart the worker
 *   submit queries containing [simulate:429|500|timeout|400]
 *   afterwards: remove GROQ_BASE_URL and restart the worker again
 *
 * The automated version, which needs none of that, is `pnpm verify:errors`.
 * Behaviour: see packages/ai-core/src/fake-llm-server.ts.
 */
import { startFakeLlmServer } from "@repo/ai-core/testing";

const port = Number(process.env.FAKE_LLM_PORT ?? 4010);
const server = await startFakeLlmServer({ port });
console.log(`🧪 fake LLM (Groq API) on ${server.url}`);
console.log("   Put [simulate:429|500|timeout|400] in a research query to trigger a fault.");
console.log("   Ctrl+C to stop.");
