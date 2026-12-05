import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createLogger } from "@repo/ai-core";
import type { DynamicModule } from "@nestjs/common";
import { LoggerModule } from "nestjs-pino";
import type { GatewayEnv } from "../env.js";

/**
 * Phase 11.3: structured logging for the gateway, with nestjs-pino.
 *
 *  - ONE line per HTTP request when it finishes (pino-http): method, URL,
 *    status, duration, request id. Plus, for a request about a job, its jobId
 *    and traceId (JobLogInterceptor, JobsService).
 *  - Nest's own `Logger` (used all over the gateway) is routed to the same
 *    pino logger (main.ts: app.useLogger), and inside a request its lines
 *    carry that request's fields too. nestjs-pino keeps the request in an
 *    AsyncLocalStorage, the same idea as the worker's log context.
 *  - The pino logger itself comes from @repo/ai-core, so the gateway and the
 *    worker write the SAME shape (service, level name, ISO time, redaction).
 */
export function loggingModule(env: GatewayEnv): DynamicModule {
  return LoggerModule.forRoot({
    pinoHttp: {
      logger: createLogger({
        service: "api-gateway",
        level: env.LOG_LEVEL,
        format: env.LOG_FORMAT,
        nodeEnv: env.NODE_ENV,
      }),
      // A request id on every line of the request: the caller's X-Request-Id
      // if it sent one (a load balancer or another service), else a new UUID.
      // Sent back in the response, so a user can quote it in a bug report.
      genReqId: (req: IncomingMessage, res: ServerResponse) => {
        const incoming = req.headers["x-request-id"];
        const id =
          typeof incoming === "string" && /^[\w.:-]{1,128}$/.test(incoming)
            ? incoming
            : randomUUID();
        res.setHeader("x-request-id", id);
        return id;
      },
      // Small request lines: no headers (cookies, auth) and no bodies (the
      // user's question is data we don't need in logs).
      serializers: {
        req: (req: { id: string; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          url: req.url,
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
      // Successful GETs at debug: the job list re-renders every few seconds
      // while a job runs (auto-refresh), and would bury everything else.
      // Writes at info, client errors at warn, server errors at error.
      customLogLevel: (req, res, err) => {
        if (err || res.statusCode >= 500) return "error";
        if (res.statusCode >= 400) return "warn";
        return req.method === "GET" ? "debug" : "info";
      },
      // Bull Board's JS/CSS files: dozens per page view, never interesting.
      autoLogging: { ignore: (req) => req.url?.startsWith("/admin/queues/static") ?? false },
    },
    // The fields a request assigns (jobId, traceId) also go on its final line.
    assignResponse: true,
  });
}
