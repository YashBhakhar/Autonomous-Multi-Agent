/**
 * Live check: one tiny call to every CONFIGURED provider.
 *   pnpm --filter @repo/ai-core smoke
 * A provider counts as configured if its API key is set (Groq, Gemini) or its
 * server answers (Ollama). Exits 1 if any configured provider fails.
 */
import { type ChatProvider, type EmbeddingsProvider, getAiEnv } from "./env.js";
import { getChatModel, getEmbeddings } from "./providers.js";

const env = getAiEnv();

async function ollamaUp(): Promise<boolean> {
  try {
    const res = await fetch(new URL("/api/tags", env.OLLAMA_BASE_URL), {
      signal: AbortSignal.timeout(1_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
const ollama = await ollamaUp();

const chatConfigured: Record<ChatProvider, string | null> = {
  groq: env.GROQ_API_KEY ? null : "GROQ_API_KEY not set",
  gemini: env.GOOGLE_API_KEY ? null : "GOOGLE_API_KEY not set",
  ollama: ollama ? null : `no Ollama server at ${env.OLLAMA_BASE_URL}`,
};
const embConfigured: Record<EmbeddingsProvider, string | null> = {
  gemini: chatConfigured.gemini,
  ollama: chatConfigured.ollama,
};

const CHECK_TIMEOUT_MS = 45_000;
let ran = 0;
let failed = 0;

/** Errors from the SDKs carry status + message, never the key; still cap the length. */
const short = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

async function check(label: string, skipReason: string | null, run: () => Promise<string>) {
  if (skipReason) {
    console.log(`⏭  ${label.padEnd(28)} skipped: ${skipReason}`);
    return;
  }
  ran++;
  console.log(`…  ${label.padEnd(28)} waiting`);
  const start = performance.now();
  // Free tiers can be very slow. Cap each check so a slow provider shows ❌
  // instead of hanging. (A real per-request timeout policy is Phase 5.5.)
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer within ${CHECK_TIMEOUT_MS} ms`)),
      CHECK_TIMEOUT_MS,
    );
  });
  try {
    const result = await Promise.race([run(), timeout]);
    console.log(`✅ ${label.padEnd(28)} ${Math.round(performance.now() - start)} ms  ${result}`);
  } catch (err) {
    failed++;
    console.log(`❌ ${label.padEnd(28)} ${short(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

for (const provider of Object.keys(chatConfigured) as ChatProvider[]) {
  const model = { groq: env.GROQ_MODEL, gemini: env.GEMINI_MODEL, ollama: env.OLLAMA_MODEL }[
    provider
  ];
  await check(`chat  ${provider} (${model})`, chatConfigured[provider], async () => {
    // 1 retry: rides out a brief 503, but an exhausted quota (429) fails in seconds.
    const reply = await getChatModel({ provider, temperature: 0, maxRetries: 1 }, env).invoke(
      "Reply with exactly one word: pong",
    );
    return `reply: ${JSON.stringify(reply.text.trim())}`;
  });
}

for (const provider of Object.keys(embConfigured) as EmbeddingsProvider[]) {
  await check(`embed ${provider}`, embConfigured[provider], async () => {
    const vector = await getEmbeddings({ provider }, env).embedQuery("hello world");
    return `dims: ${vector.length}`;
  });
}

console.log(`\nLLM_PROVIDER=${env.LLM_PROVIDER}  EMBEDDINGS_PROVIDER=${env.EMBEDDINGS_PROVIDER}`);
if (ran === 0) {
  console.log("No provider configured: add GROQ_API_KEY / GOOGLE_API_KEY to the root .env.");
  process.exit(1);
}
process.exit(failed > 0 ? 1 : 0);
