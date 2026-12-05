import { AsyncLocalStorage } from "node:async_hooks";
import { isSpanContextValid, trace } from "@opentelemetry/api";
import type { LogLevel } from "@repo/config/env";
import { pino } from "pino";
import type { DestinationStream, Logger, LoggerOptions } from "pino";
import { jobTraceId } from "./tracing.js";

/*
 * STRUCTURED LOGGING (Phase 11.3), shared by the gateway and the worker.
 *
 * A structured log line is a JSON object, not a sentence:
 *
 *   {"level":30,"time":1764585600000,"service":"ai-worker","jobId":"3f2c…",
 *    "traceId":"3f2c…","attempt":1,"step":"analyst","msg":"step started"}
 *
 * A log tool (Loki, Datadog, CloudWatch) can then FILTER on fields: every line
 * of one job across both services is `jobId = "3f2c…"`, and `traceId` is the
 * Langfuse trace of the same job: from a log line to the prompts in one click.
 *
 * Where the fields come from, without passing them through every function:
 *   - jobId (+ attempt): an AsyncLocalStorage "log context", set ONCE when the
 *     worker starts a job (withLogContext). Like OpenTelemetry's active span,
 *     it follows the async call chain, so a line logged deep in ai-core
 *     (structured.ts) still knows which job it belongs to.
 *   - traceId: the ACTIVE OpenTelemetry span's trace id when there is one;
 *     otherwise derived from the jobId (jobTraceId: the job UUID without
 *     dashes), which is what the job's trace id is anyway. So lines carry it
 *     even with tracing off, and the gateway can add it without tracing at all.
 */

export type { Logger } from "pino";

/** Fields attached to every line logged inside withLogContext. */
export interface LogContext {
  jobId?: string;
  [field: string]: unknown;
}

const logContext = new AsyncLocalStorage<LogContext>();

/** Runs `fn` with these fields on every log line it (or anything it calls) writes. */
export function withLogContext<T>(fields: LogContext, fn: () => T): T {
  return logContext.run({ ...logContext.getStore(), ...fields }, fn);
}

/** `{ jobId, traceId }` for one job: for log lines written outside its context. */
export function jobLogFields(jobId: string): { jobId: string; traceId: string } {
  return { jobId, traceId: jobTraceId(jobId) };
}

/** The context fields + traceId for the line being written now. pino calls this per line. */
export function currentLogFields(): Record<string, unknown> {
  const store = logContext.getStore();
  const span = trace.getActiveSpan()?.spanContext();
  const traceId =
    span && isSpanContextValid(span)
      ? span.traceId
      : store?.jobId
        ? jobTraceId(store.jobId)
        : undefined;
  return traceId ? { ...store, traceId } : { ...store };
}

export interface LoggingOptions {
  /** The `service` field on every line ("ai-worker", "api-gateway"). */
  service: string;
  level?: LogLevel;
  format?: "json" | "pretty";
  nodeEnv?: string;
  /** Tests: write here instead of stdout (no pretty transport). */
  destination?: DestinationStream;
}

/** The pino options, shared so both services log the same shape. */
export function loggerOptions({
  service,
  level,
  nodeEnv = process.env.NODE_ENV ?? "development",
}: LoggingOptions): LoggerOptions {
  return {
    level: level ?? (nodeEnv === "test" ? "warn" : "info"),
    base: { service }, // instead of pid + hostname (a container/orchestrator adds those)
    timestamp: pino.stdTimeFunctions.isoTime, // "2026-12-01T10:20:00.000Z", readable as is
    formatters: { level: (label) => ({ level: label }) }, // "info", not 30
    mixin: currentLogFields,
    // Secrets never reach a log line, however an object got logged.
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        'res.headers["set-cookie"]',
        // `*.x` matches ONE level down only, so the top-level name is listed too.
        "apiKey",
        "*.apiKey",
        "secretKey",
        "*.secretKey",
        "password",
        "*.password",
      ],
      censor: "[redacted]",
    },
  };
}

/** A logger with this service's options (pretty or JSON). */
export function createLogger(options: LoggingOptions): Logger {
  const base = loggerOptions(options);
  if (options.destination) return pino(base, options.destination);
  const format =
    options.format ??
    ((options.nodeEnv ?? process.env.NODE_ENV ?? "development") === "development"
      ? "pretty"
      : "json");
  if (format === "json") return pino(base);
  return pino({
    ...base,
    // pino-pretty runs in a worker thread, so formatting never blocks the app.
    transport: {
      target: "pino-pretty",
      options: {
        translateTime: "SYS:HH:MM:ss",
        ignore: "pid,hostname,service",
        messageFormat: "({service}) {msg}",
        singleLine: true,
      },
    },
  });
}

// --- The process-wide logger ----------------------------------------------------

let root: Logger | undefined;

/** Call once at process start (main.ts). Returns the logger it installed. */
export function initLogging(options: LoggingOptions): Logger {
  root = createLogger(options);
  return root;
}

/**
 * The process-wide logger, for code that can't be handed one (ai-core's
 * structured output, the processor). Before initLogging: a JSON logger with
 * the defaults, so libraries and scripts still log something sensible.
 */
export function logger(): Logger {
  root ??= createLogger({ service: "app", format: "json" });
  return root;
}
