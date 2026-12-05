import { type AiEnv, EMBEDDING_DIMENSIONS, getAiEnv } from "./env.js";
import { ProviderConfigError } from "./providers.js";

/*
 * EMBEDDINGS FOR RAG (Phase 6.3)
 *
 * An embedding model turns text into a vector (here 768 numbers) so that texts
 * with similar MEANING get vectors that point in similar directions. Search =
 * embed the question, then find the stored chunk vectors closest to it.
 *
 * Documents and questions are embedded DIFFERENTLY ("asymmetric retrieval"):
 * a question ("how does RAG reduce hallucinations?") looks nothing like the
 * paragraph that answers it. The model is told which side a text is on:
 *   - nomic-embed-text (Ollama) wants a PREFIX in the text itself:
 *     "search_document: ..." / "search_query: ...";
 *   - Gemini takes a `taskType` field: RETRIEVAL_DOCUMENT / RETRIEVAL_QUERY,
 *     plus an optional `title` for documents.
 * Same idea, different API. Mixing them up (or forgetting) silently lowers
 * search quality: nothing errors, the results are just worse.
 *
 * Why not LangChain's GoogleGenerativeAIEmbeddings (used by getEmbeddings)?
 *  1. A failed batch is SWALLOWED: it returns `[]` vectors instead of
 *     throwing (Promise.allSettled), so a 429 looks like an empty embedding
 *     and the HTTP status we classify retries on is lost.
 *  2. One `taskType` per instance, and it retries on its own (a second retry
 *     layer, which we never want: BullMQ is the only one).
 *  3. It replaces newlines with spaces, flattening paragraphs and code.
 * The REST call is small, so we make it ourselves and control all three.
 */

/** Max texts per batchEmbedContents request (a Gemini API limit). */
export const GEMINI_EMBED_BATCH_SIZE = 100;
const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta";

export interface DocumentToEmbed {
  text: string;
  /**
   * Context for the document side only, e.g. "Retrieval-augmented generation >
   * Techniques". Gemini uses it to embed the chunk "in context" without
   * changing the stored text.
   */
  title?: string;
}

export interface Embedder {
  /** Goes into chunks.embedding_model: only vectors from the SAME model are comparable. */
  readonly model: string;
  /** One unit-length vector per document, in input order. */
  embedDocuments(documents: DocumentToEmbed[]): Promise<number[][]>;
  /** The question side of a search (Phase 6.4). */
  embedQuery(text: string): Promise<number[]>;
  /** Several questions in ONE request (an eval's 10 questions = 1 API call, not 10). */
  embedQueries(texts: string[]): Promise<number[][]>;
}

/** The provider answered with an HTTP error. `status` and `errorDetails` feed classifyLlmError. */
export class EmbeddingApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** google.rpc details; a RetryInfo in here carries the provider's retryDelay. */
    readonly errorDetails: unknown[],
    readonly headers: Headers,
  ) {
    super(message);
    this.name = "EmbeddingApiError";
  }
}

/** The provider answered 200 but not with what we asked for. Not retryable. */
export class InvalidEmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidEmbeddingError";
  }
}

export interface EmbedderOptions {
  env?: AiEnv;
  /** Injectable for tests. */
  fetch?: typeof fetch;
  /**
   * Max time for one embedding request. Default: LLM_TIMEOUT_MS (30 s), fine
   * for a background job. A caller on a request path (the gateway's semantic
   * cache, 8.2) passes a much shorter budget, and treats a timeout as a miss.
   */
  timeoutMs?: number;
}

type TaskType = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

/**
 * A Gemini embedder. Only EMBEDDINGS_PROVIDER=gemini is supported here: this
 * project has no Ollama, and code we can't run is code we can't verify.
 */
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
      // Same budget as one LLM call by default. Past it: TimeoutError →
      // classified retryable.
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
    // One batch at a time: an article rarely needs more than one, and
    // parallel batches would only burst through the per-minute quota.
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

/** A vector must have exactly EMBEDDING_DIMENSIONS finite numbers, or pgvector (or search) breaks. */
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

/**
 * Scales a vector to length 1. Gemini returns unit vectors only at its full
 * 3072 dimensions; a shortened (768) one is not. Cosine distance (`<=>`)
 * ignores length, but inner product (`<#>`, faster) assumes unit vectors, so
 * storing them normalised keeps both options correct.
 */
function normalise(vector: number[]): number[] {
  const length = Math.hypot(...vector);
  if (length === 0) throw new InvalidEmbeddingError("embedding is all zeros");
  return vector.map((v) => v / length);
}

/** Google's error body: {"error":{"code":429,"message":"...","details":[...]}} */
async function toApiError(response: Response): Promise<EmbeddingApiError> {
  let message = `HTTP ${response.status}`;
  let details: unknown[] = [];
  try {
    const body = (await response.json()) as { error?: { message?: string; details?: unknown[] } };
    if (body.error?.message) message = body.error.message;
    if (Array.isArray(body.error?.details)) details = body.error.details;
  } catch {
    // not JSON (e.g. an HTML error page from a proxy): keep "HTTP <status>"
  }
  return new EmbeddingApiError(message, response.status, details, response.headers);
}
