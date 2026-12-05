// pnpm fake:llm, then set GROQ_BASE_URL=http://localhost:4010 and restart the worker
import { startFakeLlmServer } from "@repo/ai-core/testing";

const port = Number(process.env.FAKE_LLM_PORT ?? 4010);
const server = await startFakeLlmServer({ port });
console.log(`🧪 fake LLM (Groq API) on ${server.url}`);
console.log("   Put [simulate:429|500|timeout|400] in a research query to trigger a fault.");
console.log("   Ctrl+C to stop.");
