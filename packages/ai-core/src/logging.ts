import { AsyncLocalStorage } from "node:async_hooks";
import { isSpanContextValid, trace } from "@opentelemetry/api";
import type { LogLevel } from "@repo/config/env";
import { pino } from "pino";
import type { DestinationStream, Logger, LoggerOptions } from "pino";
import { jobTraceId } from "./tracing.js";

export type { Logger } from "pino";

export interface LogContext {
  jobId?: string;
  [field: string]: unknown;
}

const logContext = new AsyncLocalStorage<LogContext>();

export function withLogContext<T>(fields: LogContext, fn: () => T): T {
  return logContext.run({ ...logContext.getStore(), ...fields }, fn);
}

export function jobLogFields(jobId: string): { jobId: string; traceId: string } {
  return { jobId, traceId: jobTraceId(jobId) };
}

// falls back to the job-derived trace id so lines carry it even with tracing off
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
  service: string;
  level?: LogLevel;
  format?: "json" | "pretty";
  nodeEnv?: string;
  destination?: DestinationStream;
}

export function loggerOptions({
  service,
  level,
  nodeEnv = process.env.NODE_ENV ?? "development",
}: LoggingOptions): LoggerOptions {
  return {
    level: level ?? (nodeEnv === "test" ? "warn" : "info"),
    base: { service }, // drops pid/hostname
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    mixin: currentLogFields,
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        'res.headers["set-cookie"]',
        // `*.x` only matches one level down, so top-level names are listed too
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

let root: Logger | undefined;

export function initLogging(options: LoggingOptions): Logger {
  root = createLogger(options);
  return root;
}

export function logger(): Logger {
  root ??= createLogger({ service: "app", format: "json" });
  return root;
}
