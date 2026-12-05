// never the db or redis index `pnpm dev` uses: the tests truncate every table and flush redis
export interface IntegrationEnv {
  databaseUrl: string;
  redisUrl: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    integration: IntegrationEnv;
  }
}

export function integrationEnvFrom(env: NodeJS.ProcessEnv): IntegrationEnv {
  const dbSource = env.TEST_DATABASE_URL ?? env.DATABASE_URL;
  const redisSource = env.TEST_REDIS_URL ?? env.REDIS_URL;
  if (!dbSource || !redisSource) {
    throw new Error(
      "Set DATABASE_URL and REDIS_URL (root .env), or TEST_DATABASE_URL/TEST_REDIS_URL",
    );
  }

  const db = new URL(dbSource);
  if (!env.TEST_DATABASE_URL) db.pathname = "/research_engine_test";
  const dbName = db.pathname.slice(1);
  if (!/^[a-z0-9_]+_test$/.test(dbName)) {
    throw new Error(`Refusing to run: test database "${dbName}" must end in _test`);
  }

  const redis = new URL(redisSource);
  if (!env.TEST_REDIS_URL) redis.pathname = "/1";
  const redisDb = Number(redis.pathname.slice(1) || "0");
  if (!(redisDb > 0)) {
    throw new Error(`Refusing to run: test Redis must not be database 0 (got ${redisDb})`);
  }

  return { databaseUrl: db.href, redisUrl: redis.href };
}
