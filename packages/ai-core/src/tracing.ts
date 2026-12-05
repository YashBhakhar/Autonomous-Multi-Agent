import { CallbackHandler } from "@langfuse/langchain";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { type LangfuseSpan, propagateAttributes, startActiveObservation } from "@langfuse/tracing";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

import type { AiEnv } from "./env.js";

export interface Tracing {
  enabled: boolean;
  shutdown(): Promise<void>;
}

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
  provider.register();
  return { enabled: true, shutdown: () => provider.shutdown() };
}

// a UUID without dashes is exactly a 32-hex W3C trace id
export function jobTraceId(jobId: string): string {
  return jobId.replaceAll("-", "").toLowerCase();
}

// OTel can't start a root span with a chosen trace id, so the job span gets a fake
// remote parent with this (never exported) span id
const EXTERNAL_PARENT_SPAN_ID = "0000000000000001";

export interface TraceJobOptions {
  name: string;
  input?: unknown;
  // langfuse only indexes string values
  metadata?: Record<string, string>;
}

// retries of the same job land in the same trace
export function traceJob<T>(
  jobId: string,
  { name, input, metadata }: TraceJobOptions,
  fn: (span: LangfuseSpan) => Promise<T>,
): Promise<T> {
  return startActiveObservation(
    name,
    (span) => {
      span.update({ input, metadata });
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

export function traceStep<T>(name: string, fn: (span: LangfuseSpan) => Promise<T>): Promise<T> {
  return startActiveObservation(name, (span) => markErrors(span, fn));
}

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

export function langfuseCallbacks(): CallbackHandler[] {
  return [new CallbackHandler()];
}
