import { GoogleGenerativeAIEmbeddings, ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatGroq } from "@langchain/groq";
import { ChatOllama, OllamaEmbeddings } from "@langchain/ollama";
import { EnvValidationError } from "@repo/config/env";
import { describe, expect, it } from "vitest";

import { EMBEDDING_DIMENSIONS, getAiEnv } from "./env.js";
import { ProviderConfigError, getChatModel, getEmbeddings } from "./providers.js";

// Fake keys: constructing a model makes no network call, so these never leave the process.
const env = getAiEnv({ GROQ_API_KEY: "gsk_FAKE_SECRET", GOOGLE_API_KEY: "AIza_FAKE_SECRET" });

describe("getAiEnv", () => {
  it("applies defaults", () => {
    const defaults = getAiEnv({});
    expect(defaults.LLM_PROVIDER).toBe("groq");
    expect(defaults.EMBEDDINGS_PROVIDER).toBe("gemini");
    expect(defaults.LLM_TEMPERATURE).toBe(0.2);
  });

  it("rejects an unknown provider", () => {
    expect(() => getAiEnv({ LLM_PROVIDER: "openai" })).toThrow(EnvValidationError);
    expect(() => getAiEnv({ EMBEDDINGS_PROVIDER: "groq" })).toThrow(EnvValidationError);
  });
});

describe("getChatModel", () => {
  it.each([
    ["groq", ChatGroq],
    ["gemini", ChatGoogleGenerativeAI],
    ["ollama", ChatOllama],
  ] as const)("builds the %s model from LLM_PROVIDER", (provider, Class) => {
    expect(getChatModel({}, { ...env, LLM_PROVIDER: provider })).toBeInstanceOf(Class);
  });

  it("lets the caller override the provider (fallback)", () => {
    const model = getChatModel({ provider: "gemini" }, { ...env, LLM_PROVIDER: "groq" });
    expect(model).toBeInstanceOf(ChatGoogleGenerativeAI);
  });

  it("uses the configured model name and temperature", () => {
    const model = getChatModel(
      { temperature: 0 },
      { ...env, GROQ_MODEL: "some-model" },
    ) as ChatGroq;
    expect(model.model).toBe("some-model");
    expect(model.temperature).toBe(0);
  });

  it("passes maxRetries through to the model", () => {
    const model = getChatModel({ provider: "gemini", maxRetries: 1 }, env);
    expect(model.lc_kwargs.maxRetries).toBe(1);
  });

  it("passes maxTokens and Groq's reasoningEffort through, and leaves them unset by default", () => {
    const judge = getChatModel({ maxTokens: 4096, reasoningEffort: "low" }, env) as ChatGroq;
    expect([judge.maxTokens, judge.reasoningEffort]).toEqual([4096, "low"]);
    const plain = getChatModel({}, env) as ChatGroq;
    expect([plain.maxTokens, plain.reasoningEffort]).toEqual([undefined, undefined]);
  });

  it("names the missing key, without leaking any secret", () => {
    const noGroq = { ...env, GROQ_API_KEY: undefined };
    expect(() => getChatModel({}, noGroq)).toThrow(ProviderConfigError);
    expect(() => getChatModel({}, noGroq)).toThrow(/GROQ_API_KEY is missing/);
    try {
      getChatModel({ provider: "gemini" }, { ...env, GOOGLE_API_KEY: undefined });
    } catch (err) {
      expect((err as Error).message).not.toContain("FAKE_SECRET");
    }
  });

  it("needs no key for ollama", () => {
    const keyless = getAiEnv({ LLM_PROVIDER: "ollama" });
    expect(getChatModel({}, keyless)).toBeInstanceOf(ChatOllama);
  });
});

describe("getEmbeddings", () => {
  it("asks Gemini for 768-dim vectors", () => {
    const emb = getEmbeddings({ provider: "gemini" }, env) as GoogleGenerativeAIEmbeddings;
    expect(emb).toBeInstanceOf(GoogleGenerativeAIEmbeddings);
    expect(emb.outputDimensionality).toBe(EMBEDDING_DIMENSIONS);
  });

  it("builds Gemini embeddings by default, Ollama when asked", () => {
    expect(getEmbeddings({}, env)).toBeInstanceOf(GoogleGenerativeAIEmbeddings);
    expect(getEmbeddings({ provider: "ollama" }, env)).toBeInstanceOf(OllamaEmbeddings);
  });

  it("requires GOOGLE_API_KEY for gemini embeddings", () => {
    const noKey = { ...env, EMBEDDINGS_PROVIDER: "gemini" as const, GOOGLE_API_KEY: undefined };
    expect(() => getEmbeddings({}, noKey)).toThrow(/GOOGLE_API_KEY is missing/);
  });
});

describe("Phase 5.5 defaults", () => {
  it("turns LangChain's hidden retries off by default (the queue retries instead)", () => {
    expect(getChatModel({}, env).lc_kwargs.maxRetries).toBe(0);
    expect(getChatModel({ maxRetries: 1 }, env).lc_kwargs.maxRetries).toBe(1);
  });

  it("points Groq at GROQ_BASE_URL when set (fault injection, LLM proxies)", () => {
    const model = getChatModel({}, { ...env, GROQ_BASE_URL: "http://localhost:4010" });
    expect(model.lc_kwargs.baseUrl).toBe("http://localhost:4010");
  });

  it("defaults the request timeout to 30 s", () => {
    expect(getAiEnv({}).LLM_TIMEOUT_MS).toBe(30_000);
  });
});
