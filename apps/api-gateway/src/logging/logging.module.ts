import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createLogger } from "@repo/ai-core";
import type { DynamicModule } from "@nestjs/common";
import { LoggerModule } from "nestjs-pino";
import type { GatewayEnv } from "../env.js";

export function loggingModule(env: GatewayEnv): DynamicModule {
  return LoggerModule.forRoot({
    pinoHttp: {
      logger: createLogger({
        service: "api-gateway",
        level: env.LOG_LEVEL,
        format: env.LOG_FORMAT,
        nodeEnv: env.NODE_ENV,
      }),
      genReqId: (req: IncomingMessage, res: ServerResponse) => {
        const incoming = req.headers["x-request-id"];
        // only trust a short, safe incoming id; otherwise generate one
        const id =
          typeof incoming === "string" && /^[\w.:-]{1,128}$/.test(incoming)
            ? incoming
            : randomUUID();
        res.setHeader("x-request-id", id);
        return id;
      },
      // no headers (auth, cookies) or bodies (user queries) in logs
      serializers: {
        req: (req: { id: string; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          url: req.url,
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
      // successful GETs at debug: the job list polls while a job runs and would flood info
      customLogLevel: (req, res, err) => {
        if (err || res.statusCode >= 500) return "error";
        if (res.statusCode >= 400) return "warn";
        return req.method === "GET" ? "debug" : "info";
      },
      autoLogging: { ignore: (req) => req.url?.startsWith("/admin/queues/static") ?? false },
    },
    // put assign()ed fields (jobId, traceId) on the final request line too
    assignResponse: true,
  });
}
