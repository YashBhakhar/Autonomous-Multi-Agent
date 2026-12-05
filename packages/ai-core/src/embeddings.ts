import { type AiEnv, EMBEDDING_DIMENSIONS, getAiEnv } from "./env.js";
import { ProviderConfigError } from "./providers.js";

// hand-rolled instead of LangChain's GoogleGenerativeAIEmbeddings, which swallows failed
// batches as empty vectors, retries on its own and strips newlines

// Gemini's max texts per batchEmbedContents request
export const GEMINI_EMBED_BATCH_SIZE = 100;
const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta";

export interface DocumentToEmbed {
  text: string;
  // document side only; gives the chunk context without changing the stored text
  title?: string;
}

export interface Embedder {
  readonly model: string;
  embedDocuments(documents: DocumentToEmbed[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
  embedQueries(texts: string[]): Promise<number[][]>;
}

export class EmbeddingApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    // google.rpc details; a RetryInfo entry carries the provider's retryDelay
    readonly errorDetails: unknown[],
    readonly headers: Headers,
  ) {
    super(message);
    this.name = "EmbeddingApiError";
  }
}

// a 200 with a malformed body; not retryable
export class InvalidEmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidEmbeddingError";
  }
}

export interface EmbedderOptions {
  env?: AiEnv;
  fetch?: typeof fetch;
  // defaults to LLM_TIMEOUT_MS; request-path callers pass a much shorter budget
  timeoutMs?: number;
}

type TaskType = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

export function createEmbedder(options: EmbedderOptions = {}): Embedder {
  const env = options.env ?? getAiEnv();
  const fetchFn = options.fetch ?? fetch;
  if (env.EMBEDDINGS_PROVIDER !== "gemini") {
    throw new ProviderConfigError(
      `createEmbedder supports EMBEDDINGS_PROVIDER=gemini only (got "${env.EMBEDDINGS_PROVIDER}")`,
    );
  }
  const apiKey = env.GOOGLE_API_KEY;
  if (!apiKey)
    throw new ProviderConfigError('GOOGLE_API_KEY is missing (needed for provider "gemini")');
  const model = env.GEMINI_EMBEDDING_MODEL;
  const timeoutMs = options.timeoutMs ?? env.LLM_TIMEOUT_MS;

  async function embedBatch(batch: DocumentToEmbed[], taskType: TaskType): Promise<number[][]> {
    const response = await fetchFn(`${GEMINI_API}/models/${model}:batchEmbedContents`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey! },
      body: JSON.stringify({
        requests: batch.map((doc) => ({
          model: `models/${model}`,
          content: { parts: [{ text: doc.text }] },
          taskType,
          ...(doc.title ? { title: doc.title } : {}),
          outputDimensionality: EMBEDDING_DIMENSIONS,
        })),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw await toApiError(response);

    const body = (await response.json()) as { embeddings?: Array<{ values?: unknown }> };
    const embeddings = body.embeddings ?? [];
    if (embeddings.length !== batch.length) {
      throw new InvalidEmbeddingError(
        `asked for ${batch.length} embeddings, got ${embeddings.length}`,
      );
    }
    return embeddings.map((e, i) => normalise(checkVector(e.values, i)));
  }

  async function embed(documents: DocumentToEmbed[], taskType: TaskType): Promise<number[][]> {
    const vectors: number[][] = [];
    // sequential on purpose: parallel batches burst through the per-minute quota
    for (let i = 0; i < documents.length; i += GEMINI_EMBED_BATCH_SIZE) {
      vectors.push(
        ...(await embedBatch(documents.slice(i, i + GEMINI_EMBED_BATCH_SIZE), taskType)),
      );
    }
    return vectors;
  }

  return {
    model,
    embedDocuments: (documents) => embed(documents, "RETRIEVAL_DOCUMENT"),
    embedQuery: async (text) => (await embed([{ text }], "RETRIEVAL_QUERY"))[0]!,
    embedQueries: (texts) =>
      embed(
        texts.map((text) => ({ text })),
        "RETRIEVAL_QUERY",
      ),
  };
}

function checkVector(values: unknown, index: number): number[] {
  if (
    !Array.isArray(values) ||
    values.length !== EMBEDDING_DIMENSIONS ||
    !values.every((v) => typeof v === "number" && Number.isFinite(v))
  ) {
    const got = Array.isArray(values) ? `${values.length} values` : typeof values;
    throw new InvalidEmbeddingError(
      `embedding ${index}: expected ${EMBEDDING_DIMENSIONS} finite numbers, got ${got}`,
    );
  }
  return values as number[];
}

// gemini only returns unit vectors at the full 3072 dims; normalising keeps
// inner-product search (<#>) correct as well as cosine (<=>)
function normalise(vector: number[]): number[] {
  const length = Math.hypot(...vector);
  if (length === 0) throw new InvalidEmbeddingError("embedding is all zeros");
  return vector.map((v) => v / length);
}

async function toApiError(response: Response): Promise<EmbeddingApiError> {
  let message = `HTTP ${response.status}`;
  let details: unknown[] = [];
  try {
    const body = (await response.json()) as { error?: { message?: string; details?: unknown[] } };
    if (body.error?.message) message = body.error.message;
    if (Array.isArray(body.error?.details)) details = body.error.details;
  } catch {
    // not JSON (proxy error page), keep "HTTP <status>"
  }
  return new EmbeddingApiError(message, response.status, details, response.headers);
}
