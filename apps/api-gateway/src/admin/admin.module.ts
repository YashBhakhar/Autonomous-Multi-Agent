import { MAINTENANCE_QUEUE, RESEARCH_QUEUE } from "@repo/shared-types";
import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
import { ExpressAdapter } from "@bull-board/express";
import { BullBoardModule } from "@bull-board/nestjs";
import type { DynamicModule } from "@nestjs/common";
import { Logger, Module } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import type { GatewayEnv } from "../env.js";
import { QueueModule } from "../queue/queue.module.js";
import { basicAuth } from "./basic-auth.js";

export const ADMIN_QUEUES_ROUTE = "/admin/queues";

/**
 * Bull Board: a web UI over the queues in Redis. It reads BullMQ's own data
 * (wait/active/delayed/completed/failed lists, job data, attempts, stack
 * traces, logs, progress) and can retry, promote and delete jobs.
 *
 * It shows the QUEUE's view of a job (BullMQ in Redis). The PRODUCT's view
 * (status, events, result) lives in Postgres and the web-client.
 */
@Module({})
export class AdminModule {
  static forRoot(env: GatewayEnv): DynamicModule {
    return {
      module: AdminModule,
      // 11.3: the no-auth warning is logged when Nest CREATES this provider
      // (inside NestFactory.create, so it goes through pino), not while the
      // module tree is being described: that ran before the logger existed
      // and printed the only non-JSON line, caught by `pnpm verify:logs`.
      providers: hasAdminAuth(env)
        ? []
        : [{ provide: "ADMIN_NO_AUTH_WARNING", useFactory: warnNoAdminAuth }],
      imports: [
        // Mounts Bull Board's Express router at the route, behind the middleware.
        BullBoardModule.forRoot({
          route: ADMIN_QUEUES_ROUTE,
          adapter: ExpressAdapter,
          middleware: adminAuth(env),
          boardOptions: { uiConfig: { boardTitle: "Research queues" } },
        }),
        // Which queues to show. `name` is looked up in Nest's DI container,
        // so the queue registered by QueueModule (BullModule.registerQueue) is reused.
        QueueModule,
        BullBoardModule.forFeature(
          { name: RESEARCH_QUEUE, adapter: BullMQAdapter },
          { name: MAINTENANCE_QUEUE, adapter: BullMQAdapter },
        ),
      ],
    };
  }
}

const hasAdminAuth = (env: GatewayEnv) => Boolean(env.ADMIN_USER && env.ADMIN_PASSWORD);

function warnNoAdminAuth(): true {
  new Logger(AdminModule.name).warn(
    `${ADMIN_QUEUES_ROUTE} has NO auth: set ADMIN_USER and ADMIN_PASSWORD in .env`,
  );
  return true;
}

function adminAuth(env: GatewayEnv) {
  if (env.ADMIN_USER && env.ADMIN_PASSWORD) {
    return basicAuth({ user: env.ADMIN_USER, password: env.ADMIN_PASSWORD }, "Bull Board");
  }
  // Only reachable outside production (env.ts refuses this in production).
  // The warning: see warnNoAdminAuth.
  return (_req: Request, _res: Response, next: NextFunction) => next();
}
