import { describe, expect, it } from "vitest";

import { GEMINI_EMBED_BATCH_SIZE, InvalidEmbeddingError, createEmbedder } from "./embeddings.js";
import { EMBEDDING_DIMENSIONS, getAiEnv } from "./env.js";
import { classifyLlmError } from "./errors.js";
import { ProviderConfigError } from "./providers.js";

// Fake key: every request goes to the fake fetch below, never to Google.
const env = getAiEnv({ EMBEDDINGS_PROVIDER: "gemini", GOOGLE_API_KEY: "AIza_FAKE_SECRET" });

interface SentRequest {
  url: string;
  headers: Record<string, string>;
  body: {
    requests: Array<{
      model: string;
      content: { parts: Array<{ text: string }> };
      taskType: string;
      title?: string;
      outputDimensionality: number;
    }>;
  };
}

/** A fake Gemini: records each request and embeds text i as [i+1, 0, 0, ...] × 3 (not unit length). */
function fakeGemini(respond?: (req: SentRequest) => Response) {
  const sent: SentRequest[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const req: SentRequest = {
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string) as SentRequest["body"],
    };
    sent.push(req);
    if (respond) return respond(req);
    const embeddings = req.body.requests.map((r) => {
      const values = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
      values[0] = 3 * Number(/\d+/.exec(r.content.parts[0]!.text)?.[0] ?? 1);
      values[1] = 4; // so the length is never 1 before normalising
      return { values };
    });
    return Response.json({ embeddings });
  }) as typeof fetch;
  return { sent, embedder: createEmbedder({ env, fetch: fetchFn }) };
}

const docs = (n: number) => Array.from({ length: n }, (_, i) => ({ text: `chunk ${i}` }));

describe("createEmbedder (Gemini)", () => {
  it("sends documents as RETRIEVAL_DOCUMENT, with the title, 768 dims and the key in a header", async () => {
    const { sent, embedder } = fakeGemini();
    await embedder.embedDocuments([{ text: "a\n\nb", title: "RAG > Techniques" }, { text: "c" }]);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents",
    );
    expect(sent[0]!.url).not.toContain("AIza"); // the key never goes in the URL (logs, proxies)
    expect(sent[0]!.headers["x-goog-api-key"]).toBe("AIza_FAKE_SECRET");
    expect(sent[0]!.body.requests).toEqual([
      {
        model: "models/gemini-embedding-001",
        content: { parts: [{ text: "a\n\nb" }] }, // newlines kept
        taskType: "RETRIEVAL_DOCUMENT",
        title: "RAG > Techniques",
        outputDimensionality: EMBEDDING_DIMENSIONS,
      },
      {
        model: "models/gemini-embedding-001",
        content: { parts: [{ text: "c" }] },
        taskType: "RETRIEVAL_DOCUMENT", // no title key at all when there is none
        outputDimensionality: EMBEDDING_DIMENSIONS,
      },
    ]);
  });

  it("sends a query as RETRIEVAL_QUERY, without a title", async () => {
    const { sent, embedder } = fakeGemini();
    const vector = await embedder.embedQuery("what is RAG?");
    expect(vector).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(sent[0]!.body.requests).toEqual([
      expect.objectContaining({ taskType: "RETRIEVAL_QUERY" }),
    ]);
    expect(sent[0]!.body.requests[0]).not.toHaveProperty("title");
  });

  it("embeds several queries in ONE request, all as RETRIEVAL_QUERY, in order", async () => {
    const { sent, embedder } = fakeGemini();
    const vectors = await embedder.embedQueries(["q 1", "q 2", "q 3"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.requests.map((r) => r.taskType)).toEqual(Array(3).fill("RETRIEVAL_QUERY"));
    // "q n" was embedded as [3n, 4]: the ratio survives normalising.
    [0.75, 1.5, 2.25].forEach((ratio, i) =>
      expect(vectors[i]![0]! / vectors[i]![1]!).toBeCloseTo(ratio),
    );
  });

  it(`batches at ${GEMINI_EMBED_BATCH_SIZE} per request and keeps the input order`, async () => {
    const { sent, embedder } = fakeGemini();
    const vectors = await embedder.embedDocuments(docs(250));
    expect(sent.map((s) => s.body.requests.length)).toEqual([100, 100, 50]);
    expect(vectors).toHaveLength(250);
    // Vector i was built from "chunk i": [3i, 4] → normalised [3i, 4] / length
    vectors.forEach((v, i) => expect(v[0]! / v[1]!).toBeCloseTo((3 * i) / 4));
  });

  it("returns unit-length vectors (Gemini's 768-dim output is not normalised)", async () => {
    const { embedder } = fakeGemini();
    const [v] = await embedder.embedDocuments([{ text: "chunk 1" }]);
    expect(Math.hypot(...v!)).toBeCloseTo(1, 10);
    expect(v!.slice(0, 2)).toEqual([0.6, 0.8]); // [3, 4] / 5
  });

  it("makes no request for an empty list", async () => {
    const { sent, embedder } = fakeGemini();
    expect(await embedder.embedDocuments([])).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("stops at the first failed batch: an error is thrown, never an empty vector", async () => {
    let calls = 0;
    const { embedder } = fakeGemini(() =>
      ++calls === 2
        ? Response.json({ error: { code: 503, message: "overloaded" } }, { status: 503 })
        : Response.json({
            embeddings: Array.from({ length: 100 }, () => ({
              values: new Array<number>(EMBEDDING_DIMENSIONS).fill(1),
            })),
          }),
    );
    await expect(embedder.embedDocuments(docs(250))).rejects.toMatchObject({ status: 503 });
    expect(calls).toBe(2); // the third batch was never sent
  });

  it("aborts a request that takes longer than timeoutMs, with a retryable TimeoutError", async () => {
    // A fetch that never answers on its own: only the abort signal ends it.
    const hang = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) =>
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      )) as unknown as typeof fetch;
    const embedder = createEmbedder({ env, fetch: hang, timeoutMs: 50 });
    const err = await embedder.embedQuery("q").catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "TimeoutError" });
    expect(classifyLlmError(err).kind).toBe("timeout");
  });

  describe("errors, as classifyLlmError sees them", () => {
    const failWith = async (
      status: number,
      body: unknown,
      headers: Record<string, string> = {},
    ) => {
      const { embedder } = fakeGemini(() => Response.json(body, { status, headers }));
      const err = await embedder.embedDocuments(docs(1)).catch((e: unknown) => e);
      return classifyLlmError(err);
    };

    it("429 with Gemini's RetryInfo: retryable, and keeps the provider's delay", async () => {
      const info = await failWith(429, {
        error: {
          code: 429,
          message: "Quota exceeded for metric embed_content_free_tier_requests",
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "38s" }],
        },
      });
      expect(info).toMatchObject({ kind: "rate_limited", retryable: true, retryAfterMs: 38_000 });
      expect(info.message).toMatch(/Quota exceeded/);
    });

    it("400 (bad request): NOT retryable", async () => {
      const info = await failWith(400, { error: { code: 400, message: "Invalid task type" } });
      expect(info).toMatchObject({ kind: "bad_request", retryable: false, status: 400 });
    });

    it("403 (bad key): NOT retryable", async () => {
      expect(await failWith(403, { error: { message: "API key not valid" } })).toMatchObject({
        kind: "auth",
        retryable: false,
      });
    });

    it("a non-JSON error page still keeps the status", async () => {
      const { embedder } = fakeGemini(
        () => new Response("<html>bad gateway</html>", { status: 502 }),
      );
      const info = classifyLlmError(await embedder.embedQuery("q").catch((e: unknown) => e));
      expect(info).toMatchObject({ kind: "server_error", retryable: true, message: "HTTP 502" });
    });

    it.each([
      ["the wrong size", { embeddings: [{ values: [1, 2, 3] }] }, /expected 768.*got 3 values/],
      ["no values", { embeddings: [{}] }, /got undefined/],
      ["too few embeddings", { embeddings: [] }, /asked for 1 embeddings, got 0/],
      [
        "a NaN",
        { embeddings: [{ values: [Number.NaN, ...new Array(767).fill(1)] }] },
        /finite numbers/,
      ],
      ["all zeros", { embeddings: [{ values: new Array(768).fill(0) }] }, /all zeros/],
    ])("a 200 with %s: InvalidEmbeddingError, NOT retryable", async (_, body, message) => {
      // JSON turns NaN into null, which fails the same check.
      const { embedder } = fakeGemini(() => Response.json(body));
      const err = await embedder.embedQuery("q").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InvalidEmbeddingError);
      expect((err as Error).message).toMatch(message);
      expect(classifyLlmError(err)).toMatchObject({ kind: "invalid_output", retryable: false });
    });
  });

  it("refuses a provider it doesn't implement, and a missing key, naming the variable only", () => {
    expect(() => createEmbedder({ env: { ...env, EMBEDDINGS_PROVIDER: "ollama" } })).toThrow(
      ProviderConfigError,
    );
    expect(() => createEmbedder({ env: { ...env, GOOGLE_API_KEY: undefined } })).toThrow(
      /GOOGLE_API_KEY is missing/,
    );
  });
});
