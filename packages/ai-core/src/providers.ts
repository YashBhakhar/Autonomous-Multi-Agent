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

/** Returns the key, or throws naming the variable (never its value). */
function requireKey(value: string | undefined, name: string, provider: string): string {
  if (!value)
    throw new ProviderConfigError(`${name} is missing (needed for provider "${provider}")`);
  return value;
}

export interface ChatModelOptions {
  /** Overrides LLM_PROVIDER, e.g. to fall back to another provider. */
  provider?: ChatProvider;
  /** Overrides LLM_TEMPERATURE for this model. */
  temperature?: number;
  /**
   * How many times LangChain ITSELF retries a failed call, in-process and
   * hidden, with its own back-off that ignores Retry-After. Default 0
   * (LangChain's own default is 6): retrying is the QUEUE's job, where it is
   * visible (Bull Board, Langfuse, the UI) and respects Retry-After
   * (Phase 5.5, see classifyLlmError and the worker's backoff strategy).
   * Scripts like the smoke test may pass 1 to ride out a blip.
   */
  maxRetries?: number;
  /**
   * Max OUTPUT tokens per call. Unset = whatever the provider defaults to.
   * For reasoning models (gpt-oss) the hidden reasoning counts too: a 10.3
   * eval judge call stopped at exactly 2,048 output tokens, mid-JSON, with
   * no limit set by us. Set it when an answer can be long.
   */
  maxTokens?: number;
  /**
   * Groq gpt-oss only: how much hidden reasoning before the answer. "low"
   * is cheaper and faster, enough for simple checks (the eval judge).
   */
  reasoningEffort?: "low" | "medium" | "high";
}

/**
 * The ONLY place that knows which chat-model class to build. Callers get the
 * common LangChain interface (`invoke`, `stream`, `withStructuredOutput`) and
 * never import a provider package themselves.
 */
export function getChatModel(
  options: ChatModelOptions = {},
  env: AiEnv = getAiEnv(),
): BaseChatModel {
  const provider = options.provider ?? env.LLM_PROVIDER;
  const temperature = options.temperature ?? env.LLM_TEMPERATURE;
  const maxRetries = options.maxRetries ?? 0; // see ChatModelOptions.maxRetries
  // Every LLM call is traced to Langfuse (a no-op until initTracing() is called with keys).
  const callbacks = langfuseCallbacks();

  switch (provider) {
    case "groq":
      return new ChatGroq({
        apiKey: requireKey(env.GROQ_API_KEY, "GROQ_API_KEY", provider),
        model: env.GROQ_MODEL,
        baseUrl: env.GROQ_BASE_URL, // undefined = Groq's real API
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
  /** Overrides EMBEDDINGS_PROVIDER. */
  provider?: EmbeddingsProvider;
}

/** Embeddings model producing EMBEDDING_DIMENSIONS-long vectors, whichever provider is used. */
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

/** Compile error if a new provider is added to the enum but not to a switch. */
function assertNever(value: never): never {
  throw new ProviderConfigError(`Unknown provider: ${String(value)}`);
}
