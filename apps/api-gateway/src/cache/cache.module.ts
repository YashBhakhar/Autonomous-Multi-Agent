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

// null disables the semantic cache; the gateway still works without embeddings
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
