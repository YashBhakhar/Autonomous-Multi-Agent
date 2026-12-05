import { jobLogFields } from "@repo/ai-core";
import type { CallHandler, ExecutionContext, NestInterceptor } from "@nestjs/common";
import { Injectable } from "@nestjs/common";
import type { Request } from "express";
import { PinoLogger } from "nestjs-pino";
import type { Observable } from "rxjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// interceptor rather than middleware because req.params is only set after routing.
// POST /jobs has no id yet; JobsService assigns the fields itself.
@Injectable()
export class JobLogInterceptor implements NestInterceptor {
  constructor(private readonly logger: PinoLogger) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const id = context.switchToHttp().getRequest<Request>().params?.id;
    if (typeof id === "string" && UUID.test(id)) this.logger.assign(jobLogFields(id));
    return next.handle();
  }
}
