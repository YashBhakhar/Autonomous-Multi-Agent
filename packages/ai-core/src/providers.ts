import type { Embeddings } from "@langchain/core/embeddings";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ChatGoogleGenerativeAI, GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import { ChatGroq } from "@langchain/groq";
import { ChatOllama, OllamaEmbeddings } from "@langchain/ollama";

import {
  type AiEnv,
  type ChatProvider,
  EMBEDDING_DIMENSIONS,
  type EmbeddingsProvider,
  getAiEnv,
} from "./env.js";
import { langfuseCallbacks } from "./tracing.js";

export class ProviderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderConfigError";
  }
}

function requireKey(value: string | undefined, name: string, provider: string): string {
  if (!value)
    throw new ProviderConfigError(`${name} is missing (needed for provider "${provider}")`);
  return value;
}

export interface ChatModelOptions {
  provider?: ChatProvider;
  temperature?: number;
  // defaults to 0 (langchain's default is 6): retries belong to the queue, which
  // honours Retry-After and shows each attempt
  maxRetries?: number;
  // reasoning tokens count toward this on gpt-oss; unset, the provider caps at ~2048
  maxTokens?: number;
  // groq gpt-oss only
  reasoningEffort?: "low" | "medium" | "high";
}

export function getChatModel(
  options: ChatModelOptions = {},
  env: AiEnv = getAiEnv(),
): BaseChatModel {
  const provider = options.provider ?? env.LLM_PROVIDER;
  const temperature = options.temperature ?? env.LLM_TEMPERATURE;
  const maxRetries = options.maxRetries ?? 0;
  const callbacks = langfuseCallbacks();

  switch (provider) {
    case "groq":
      return new ChatGroq({
        apiKey: requireKey(env.GROQ_API_KEY, "GROQ_API_KEY", provider),
        model: env.GROQ_MODEL,
        baseUrl: env.GROQ_BASE_URL,
        temperature,
        maxRetries,
        callbacks,
        ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      });
    case "gemini":
      return new ChatGoogleGenerativeAI({
        apiKey: requireKey(env.GOOGLE_API_KEY, "GOOGLE_API_KEY", provider),
        model: env.GEMINI_MODEL,
        temperature,
        maxRetries,
        callbacks,
        ...(options.maxTokens ? { maxOutputTokens: options.maxTokens } : {}),
      });
    case "ollama":
      return new ChatOllama({
        baseUrl: env.OLLAMA_BASE_URL,
        model: env.OLLAMA_MODEL,
        temperature,
        maxRetries,
        callbacks,
      });
    default:
      return assertNever(provider);
  }
}

export interface EmbeddingsOptions {
  provider?: EmbeddingsProvider;
}

export function getEmbeddings(
  options: EmbeddingsOptions = {},
  env: AiEnv = getAiEnv(),
): Embeddings {
  const provider = options.provider ?? env.EMBEDDINGS_PROVIDER;

  switch (provider) {
    case "gemini":
      return new GoogleGenerativeAIEmbeddings({
        apiKey: requireKey(env.GOOGLE_API_KEY, "GOOGLE_API_KEY", provider),
        model: env.GEMINI_EMBEDDING_MODEL,
        outputDimensionality: EMBEDDING_DIMENSIONS,
      });
    case "ollama":
      return new OllamaEmbeddings({
        baseUrl: env.OLLAMA_BASE_URL,
        model: env.OLLAMA_EMBEDDING_MODEL,
        dimensions: EMBEDDING_DIMENSIONS,
      });
    default:
      return assertNever(provider);
  }
}

function assertNever(value: never): never {
  throw new ProviderConfigError(`Unknown provider: ${String(value)}`);
}
