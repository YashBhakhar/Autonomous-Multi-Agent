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

@Module({})
export class AdminModule {
  static forRoot(env: GatewayEnv): DynamicModule {
    return {
      module: AdminModule,
      // warn from a provider factory so it runs after pino is set up, not at module definition
      providers: hasAdminAuth(env)
        ? []
        : [{ provide: "ADMIN_NO_AUTH_WARNING", useFactory: warnNoAdminAuth }],
      imports: [
        BullBoardModule.forRoot({
          route: ADMIN_QUEUES_ROUTE,
          adapter: ExpressAdapter,
          middleware: adminAuth(env),
          boardOptions: { uiConfig: { boardTitle: "Research queues" } },
        }),
        // forFeature resolves queues by name from DI, so QueueModule must be imported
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
  return (_req: Request, _res: Response, next: NextFunction) => next();
}
