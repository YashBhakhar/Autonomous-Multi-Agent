import { ProviderConfigError, createEmbedder } from "@repo/ai-core";
import type { Embedder } from "@repo/ai-core";
import type { DynamicModule } from "@nestjs/common";
import { Global, Logger, Module } from "@nestjs/common";
import type { GatewayEnv } from "../env.js";
import { ExactCacheService } from "./exact-cache.service.js";
import {
  EMBEDDER,
  SEMANTIC_CACHE_THRESHOLD,
  SemanticCacheService,
} from "./semantic-cache.service.js";

/**
 * Both result caches (Phase 8): exact (Redis, 8.1) and semantic (pgvector,
 * 8.2). Global, like the DB and Redis modules, because it's configured once
 * from the env.
 */
@Global()
@Module({})
export class CacheModule {
  static forRoot(env: GatewayEnv): DynamicModule {
    return {
      module: CacheModule,
      providers: [
        ExactCacheService,
        SemanticCacheService,
        { provide: EMBEDDER, useFactory: () => embedderOrNull(env) },
        { provide: SEMANTIC_CACHE_THRESHOLD, useValue: env.SEMANTIC_CACHE_THRESHOLD },
      ],
      exports: [ExactCacheService, SemanticCacheService],
    };
  }
}

/**
 * The query embedder, or null (semantic cache OFF) when the provider isn't
 * configured: the gateway still starts, it just doesn't do semantic lookups.
 * Unlike the worker, the gateway can do its job without embeddings.
 */
function embedderOrNull(env: GatewayEnv): Embedder | null {
  const logger = new Logger(CacheModule.name);
  try {
    const embedder = createEmbedder({ env, timeoutMs: env.SEMANTIC_CACHE_EMBED_TIMEOUT_MS });
    logger.log(
      `semantic cache ON: ${embedder.model}, threshold ${env.SEMANTIC_CACHE_THRESHOLD}, ` +
        `embed timeout ${env.SEMANTIC_CACHE_EMBED_TIMEOUT_MS} ms`,
    );
    return embedder;
  } catch (err) {
    if (!(err instanceof ProviderConfigError)) throw err;
    logger.warn(`semantic cache OFF: ${err.message}`);
    return null;
  }
}
