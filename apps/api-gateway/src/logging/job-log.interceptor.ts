import { jobLogFields } from "@repo/ai-core";
import type { CallHandler, ExecutionContext, NestInterceptor } from "@nestjs/common";
import { Injectable } from "@nestjs/common";
import type { Request } from "express";
import { PinoLogger } from "nestjs-pino";
import type { Observable } from "rxjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Phase 11.3: a request ABOUT a job (`/jobs/:id`, `/jobs/:id/stream`,
 * `/jobs/:id/sources`) gets that job's jobId and traceId on every line it
 * logs, its final request line included. Searching the logs for one job then
 * finds the gateway's lines next to the worker's, and traceId opens the
 * job's Langfuse trace. (POST /jobs has no id yet: JobsService assigns it
 * once the job exists.)
 *
 * An interceptor runs after routing, so `req.params` is filled in. Only a
 * well-formed UUID is assigned: the 400 for a bad id is the pipe's job.
 */
@Injectable()
export class JobLogInterceptor implements NestInterceptor {
  constructor(private readonly logger: PinoLogger) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const id = context.switchToHttp().getRequest<Request>().params?.id;
    if (typeof id === "string" && UUID.test(id)) this.logger.assign(jobLogFields(id));
    return next.handle();
  }
}
