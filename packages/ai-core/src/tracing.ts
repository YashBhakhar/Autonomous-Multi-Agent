import { CallbackHandler } from "@langfuse/langchain";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { type LangfuseSpan, propagateAttributes, startActiveObservation } from "@langfuse/tracing";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

import type { AiEnv } from "./env.js";

/*
 * HOW THE PIECES FIT (Langfuse SDK v6 is built on OpenTelemetry):
 *
 *   span / observation  one timed unit of work (a step, an LLM call). Has a
 *                       trace id, its own span id, and a parent span id.
 *   trace               all spans sharing one trace id = one job here.
 *   active context      OpenTelemetry tracks "the current span" through async
 *                       code (AsyncLocalStorage). A span started inside
 *                       another's callback becomes its child automatically.
 *   span processor      receives finished spans, BATCHES them and sends them
 *                       to Langfuse over HTTP in the background.
 *   CallbackHandler     LangChain → Langfuse bridge: turns each model call
 *                       into a "generation" span (prompt, output, model,
 *                       tokens, latency) under the current active span.
 */

export interface Tracing {
  enabled: boolean;
  /** Flushes buffered spans to Langfuse, then stops. Await it before exit. */
  shutdown(): Promise<void>;
}

/**
 * Call ONCE at process start, before any traced work. Without Langfuse keys
 * it does nothing, and every helper below still works (spans go nowhere).
 */
export function initTracing(env: AiEnv): Tracing {
  if (!env.LANGFUSE_PUBLIC_KEY || !env.LANGFUSE_SECRET_KEY) {
    return { enabled: false, shutdown: async () => {} };
  }
  const provider = new NodeTracerProvider({
    spanProcessors: [
      new LangfuseSpanProcessor({
        publicKey: env.LANGFUSE_PUBLIC_KEY,
        secretKey: env.LANGFUSE_SECRET_KEY,
        baseUrl: env.LANGFUSE_BASE_URL,
      }),
    ],
  });
  // Global registration: @langfuse/tracing and the CallbackHandler find it
  // through the OpenTelemetry API, not through an import.
  provider.register();
  return { enabled: true, shutdown: () => provider.shutdown() };
}

/**
 * Trace id for a job: the job's UUID without dashes. A UUID is 128 bits =
 * 32 hex chars, exactly the W3C trace-id format, so no hashing is needed and
 * the Langfuse trace id is recognisably the job id.
 */
export function jobTraceId(jobId: string): string {
  return jobId.replaceAll("-", "").toLowerCase();
}

// OpenTelemetry can't start a ROOT span with a chosen trace id, so the job
// span pretends to have a remote parent with this (never exported) span id.
// The same trick as distributed tracing across services.
const EXTERNAL_PARENT_SPAN_ID = "0000000000000001";

export interface TraceJobOptions {
  /** Trace name in the Langfuse UI. */
  name: string;
  input?: unknown;
  /** Searchable in Langfuse (string values only). */
  metadata?: Record<string, string>;
}

/**
 * Runs `fn` inside the job's trace. Every span and LLM call started inside
 * `fn` (however deeply awaited) lands in the same trace. Calling it again for
 * the same job (a BullMQ retry) adds another root span to the SAME trace, so
 * one job = one trace, retries included.
 */
export function traceJob<T>(
  jobId: string,
  { name, input, metadata }: TraceJobOptions,
  fn: (span: LangfuseSpan) => Promise<T>,
): Promise<T> {
  return startActiveObservation(
    name,
    (span) => {
      span.update({ input, metadata });
      // Trace-level attributes, applied to every span created inside.
      return propagateAttributes({ traceName: name, metadata }, () => markErrors(span, fn));
    },
    {
      parentSpanContext: {
        traceId: jobTraceId(jobId),
        spanId: EXTERNAL_PARENT_SPAN_ID,
        traceFlags: 1,
      },
    },
  );
}

/** One child span (e.g. a workflow step) under the current active span. */
export function traceStep<T>(name: string, fn: (span: LangfuseSpan) => Promise<T>): Promise<T> {
  return startActiveObservation(name, (span) => markErrors(span, fn));
}

/** A thrown error shows as level ERROR (red in Langfuse) with its message, then rethrows. */
async function markErrors<T>(span: LangfuseSpan, fn: (span: LangfuseSpan) => Promise<T>) {
  try {
    return await fn(span);
  } catch (err) {
    span.update({
      level: "ERROR",
      statusMessage: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * The Langfuse LangChain callback. `getChatModel` attaches it to every model
 * it builds, so EVERY LLM call is traced without callers remembering to.
 * Safe to share between concurrent calls: it tracks runs by LangChain run id
 * and takes its parent from the active OpenTelemetry context.
 */
export function langfuseCallbacks(): CallbackHandler[] {
  return [new CallbackHandler()];
}
