/**
 * Where the integration tests (10.2) run: a SEPARATE Postgres database and a
 * SEPARATE Redis database index, never the ones `pnpm dev` uses. The tests
 * truncate every table and flush Redis between tests, so pointing them at the
 * real data would wipe it. The guards below make that impossible by mistake.
 */
export interface IntegrationEnv {
  /** postgresql://…/research_engine_test */
  databaseUrl: string;
  /** redis://…/1 */
  redisUrl: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    integration: IntegrationEnv;
  }
}

/**
 * TEST_DATABASE_URL / TEST_REDIS_URL if set; otherwise DATABASE_URL with the
 * database renamed to `research_engine_test`, and REDIS_URL with index 1.
 * Throws (and the suite doesn't start) unless the database name ends in
 * `_test` and the Redis index is not 0.
 */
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
