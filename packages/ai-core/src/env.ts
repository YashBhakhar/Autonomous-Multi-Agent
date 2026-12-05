import { parseEnv } from "@repo/config/env";
import { z } from "zod";

export const CHAT_PROVIDERS = ["groq", "gemini", "ollama"] as const;
export type ChatProvider = (typeof CHAT_PROVIDERS)[number];

// Groq has no embeddings API, so it isn't an option here.
export const EMBEDDINGS_PROVIDERS = ["gemini", "ollama"] as const;
export type EmbeddingsProvider = (typeof EMBEDDINGS_PROVIDERS)[number];

/**
 * Every vector we store must have this many dimensions: the pgvector column
 * (Phase 6) is declared vector(768). nomic-embed-text is always 768;
 * gemini-embedding-001 is 3072 by default, so we ask it for 768.
 */
export const EMBEDDING_DIMENSIONS = 768;

/**
 * AI settings, as a plain shape so an app can merge it into its own schema:
 * `coreEnvSchema.extend(aiEnvShape)`. API keys are optional HERE because only
 * the selected provider needs one. The factory checks that at construction time.
 */
export const aiEnvShape = {
  LLM_PROVIDER: z.enum(CHAT_PROVIDERS).default("groq"),
  // Gemini: the provider this project actually runs (no Ollama), and the only
  // one createEmbedder (Phase 6.3) implements.
  EMBEDDINGS_PROVIDER: z.enum(EMBEDDINGS_PROVIDERS).default("gemini"),

  GROQ_API_KEY: z.string().optional(),
  // Check what your key can use: GET https://api.groq.com/openai/v1/models
  GROQ_MODEL: z.string().default("openai/gpt-oss-120b"),
  // Normally unset (= Groq's real API). Points the Groq client somewhere else:
  // the fake LLM server for fault injection (scripts/fake-llm.ts), or, in a
  // company, an LLM proxy/gateway such as LiteLLM.
  GROQ_BASE_URL: z.url().optional(),

  GOOGLE_API_KEY: z.string().optional(),
  // Flash-Lite: the larger free-tier daily quota (gemini-3.6-flash allows only
  // 20 requests/day/model on the free tier).
  GEMINI_MODEL: z.string().default("gemini-3.5-flash-lite"),
  GEMINI_EMBEDDING_MODEL: z.string().default("gemini-embedding-001"),

  OLLAMA_BASE_URL: z.url().default("http://localhost:11434"),
  OLLAMA_MODEL: z.string().default("llama3.2"),
  OLLAMA_EMBEDDING_MODEL: z.string().default("nomic-embed-text"),

  // Low by default: agents should be consistent, not creative.
  LLM_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.2),
  // Max time for ONE LLM call (Phase 5.5). Past it, the call is aborted and
  // treated as a retryable timeout. Generous: a reasoning model writing a
  // long answer can legitimately take tens of seconds.
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),

  // --- Langfuse tracing (Phase 5.3). Optional: without both keys, tracing is off. ---
  LANGFUSE_PUBLIC_KEY: z.string().startsWith("pk-lf-").optional(),
  LANGFUSE_SECRET_KEY: z.string().startsWith("sk-lf-").optional(),
  // EU: https://cloud.langfuse.com   US: https://us.cloud.langfuse.com
  LANGFUSE_BASE_URL: z.url().default("https://cloud.langfuse.com"),
};

export const aiEnvSchema = z.object(aiEnvShape);
export type AiEnv = z.infer<typeof aiEnvSchema>;

/** Parses the AI settings from process.env (or a given source). Throws EnvValidationError. */
export function getAiEnv(source: Record<string, string | undefined> = process.env): AiEnv {
  return parseEnv(aiEnvSchema, source);
}
