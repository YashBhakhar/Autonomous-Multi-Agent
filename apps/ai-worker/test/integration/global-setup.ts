import { fileURLToPath } from "node:url";
import { createDb, migrateDatabase } from "@repo/db";
import type { TestProject } from "vitest/node";
import { integrationEnvFrom } from "./test-env.js";

/**
 * Runs ONCE, before any integration test file (Vitest `globalSetup`):
 *  1. works out the test database and Redis index (with the safety guards);
 *  2. creates `research_engine_test` if it doesn't exist;
 *  3. runs the migrations on it, the same SQL as `pnpm db:migrate`, so its
 *     schema is always the current one (a new migration is picked up on the
 *     next run, no manual step).
 * The tests get the URLs through `inject("integration")`.
 */
export default async function setup(project: TestProject): Promise<void> {
  // Only the URLs are read from .env (no API keys reach the tests).
  try {
    process.loadEnvFile(fileURLToPath(new URL("../../../../.env", import.meta.url)));
  } catch {
    // no .env (e.g. CI): the variables come from the real environment
  }
  const env = integrationEnvFrom(process.env);

  await createDatabaseIfMissing(env.databaseUrl);
  await migrateDatabase(env.databaseUrl);

  project.provide("integration", env);
}

/** Also used by the load test (10.4), which runs outside Vitest. */
export async function createDatabaseIfMissing(databaseUrl: string): Promise<void> {
  const target = new URL(databaseUrl);
  const name = target.pathname.slice(1); // validated by integrationEnvFrom: [a-z0-9_]+_test
  // CREATE DATABASE can't run inside the database it creates: connect to the
  // server's default `postgres` database to do it.
  const admin = new URL(databaseUrl);
  admin.pathname = "/postgres";
  const { pool } = createDb(admin.href, { maxConnections: 1 });
  try {
    const exists = await pool.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (exists.rowCount === 0) {
      // An identifier can't be a $1 parameter; the name is validated above.
      await pool.query(`CREATE DATABASE "${name}"`);
      console.log(`created database ${name}`);
    }
  } finally {
    await pool.end();
  }
}
