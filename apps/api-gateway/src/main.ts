// Must be the first import: it adds `Reflect.getMetadata`, which Nest's
// decorators and DI container rely on.
import "reflect-metadata";

import { loadEnv } from "@repo/config/env";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { LoggerErrorInterceptor, Logger as PinoNestLogger } from "nestjs-pino";
import { AppModule } from "./app.module.js";
import { gatewayEnvSchema } from "./env.js";

// Validate the environment BEFORE building the app. On a bad .env this prints
// a readable list of problems and exits with code 1 (see @repo/config/env).
const env = loadEnv(gatewayEnvSchema);

// Builds the dependency graph: scans modules, creates every provider, and
// maps every controller route. Fails here if a dependency can't be resolved
// or the database is unreachable (see DatabaseModule).
// bufferLogs: Nest's startup lines wait until pino is installed (next line),
// instead of going out in Nest's own format first.
const app = await NestFactory.create(AppModule.forRoot(env), { bufferLogs: true });
// 11.3: every `new Logger(...)` in the gateway now writes through pino.
app.useLogger(app.get(PinoNestLogger));
// A thrown error is attached (with its stack) to its request's log line.
app.useGlobalInterceptors(new LoggerErrorInterceptor());

// On SIGINT/SIGTERM (Ctrl+C), run the onApplicationShutdown hooks, so the
// database pool closes cleanly instead of being cut off.
app.enableShutdownHooks();

// The browser opens the SSE stream directly from the web-client's origin
// (localhost:3000) to this one (localhost:4000). Without this header the
// browser receives the response but refuses to hand it to the page.
app.enableCors({ origin: env.CORS_ORIGIN });

await app.listen(env.GATEWAY_PORT);
new Logger("Bootstrap").log(`api-gateway listening on http://localhost:${env.GATEWAY_PORT}`);
