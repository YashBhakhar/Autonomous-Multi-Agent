// must be the first import
import "reflect-metadata";

import { loadEnv } from "@repo/config/env";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { LoggerErrorInterceptor, Logger as PinoNestLogger } from "nestjs-pino";
import { AppModule } from "./app.module.js";
import { gatewayEnvSchema } from "./env.js";

const env = loadEnv(gatewayEnvSchema);

// bufferLogs holds startup lines until pino is installed below
const app = await NestFactory.create(AppModule.forRoot(env), { bufferLogs: true });
app.useLogger(app.get(PinoNestLogger));
app.useGlobalInterceptors(new LoggerErrorInterceptor());

app.enableShutdownHooks();

// the browser opens the SSE stream cross-origin from the web-client
app.enableCors({ origin: env.CORS_ORIGIN });

await app.listen(env.GATEWAY_PORT);
new Logger("Bootstrap").log(`api-gateway listening on http://localhost:${env.GATEWAY_PORT}`);
