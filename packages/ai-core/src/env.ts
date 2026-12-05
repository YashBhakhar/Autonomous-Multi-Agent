import { parseEnv } from "@repo/config/env";
import { z } from "zod";

export const CHAT_PROVIDERS = ["groq", "gemini", "ollama"] as const;
export type ChatProvider = (typeof CHAT_PROVIDERS)[number];

// groq has no embeddings API
export const EMBEDDINGS_PROVIDERS = ["gemini", "ollama"] as const;
export type EmbeddingsProvider = (typeof EMBEDDINGS_PROVIDERS)[number];

// must match the vector(768) column; gemini-embedding-001 defaults to 3072 so we request 768
export const EMBEDDING_DIMENSIONS = 768;

// keys are optional here; only the selected provider needs one
export const aiEnvShape = {
  LLM_PROVIDER: z.enum(CHAT_PROVIDERS).default("groq"),
  EMBEDDINGS_PROVIDER: z.enum(EMBEDDINGS_PROVIDERS).default("gemini"),

  GROQ_API_KEY: z.string().optional(),
  GROQ_MODEL: z.string().default("openai/gpt-oss-120b"),
  // unset = real Groq API; set it to point at the fake LLM server or a proxy
  GROQ_BASE_URL: z.url().optional(),

  GOOGLE_API_KEY: z.string().optional(),
  // flash-lite has a bigger free-tier daily quota than flash (20 req/day)
  GEMINI_MODEL: z.string().default("gemini-3.5-flash-lite"),
  GEMINI_EMBEDDING_MODEL: z.string().default("gemini-embedding-001"),

  OLLAMA_BASE_URL: z.url().default("http://localhost:11434"),
  OLLAMA_MODEL: z.string().default("llama3.2"),
  OLLAMA_EMBEDDING_MODEL: z.string().default("nomic-embed-text"),

  LLM_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.2),
  // per call; generous because reasoning models can take tens of seconds
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),

  // tracing is off unless both keys are set
  LANGFUSE_PUBLIC_KEY: z.string().startsWith("pk-lf-").optional(),
  LANGFUSE_SECRET_KEY: z.string().startsWith("sk-lf-").optional(),
  // EU: https://cloud.langfuse.com   US: https://us.cloud.langfuse.com
  LANGFUSE_BASE_URL: z.url().default("https://cloud.langfuse.com"),
};

export const aiEnvSchema = z.object(aiEnvShape);
export type AiEnv = z.infer<typeof aiEnvSchema>;

export function getAiEnv(source: Record<string, string | undefined> = process.env): AiEnv {
  return parseEnv(aiEnvSchema, source);
}
