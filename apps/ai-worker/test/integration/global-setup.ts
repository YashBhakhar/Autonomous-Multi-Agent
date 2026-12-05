import { fileURLToPath } from "node:url";
import { createDb, migrateDatabase } from "@repo/db";
import type { TestProject } from "vitest/node";
import { integrationEnvFrom } from "./test-env.js";

export default async function setup(project: TestProject): Promise<void> {
  // only the urls are read from .env; no api keys reach the tests
  try {
    process.loadEnvFile(fileURLToPath(new URL("../../../../.env", import.meta.url)));
  } catch {
    // no .env (e.g. ci): the variables come from the real environment
  }
  const env = integrationEnvFrom(process.env);

  await createDatabaseIfMissing(env.databaseUrl);
  await migrateDatabase(env.databaseUrl);

  project.provide("integration", env);
}

export async function createDatabaseIfMissing(databaseUrl: string): Promise<void> {
  const target = new URL(databaseUrl);
  const name = target.pathname.slice(1); // validated by integrationEnvFrom: [a-z0-9_]+_test
  // CREATE DATABASE can't run inside the database it creates, so connect to `postgres`
  const admin = new URL(databaseUrl);
  admin.pathname = "/postgres";
  const { pool } = createDb(admin.href, { maxConnections: 1 });
  try {
    const exists = await pool.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (exists.rowCount === 0) {
      // an identifier can't be a $1 parameter; the name is validated above
      await pool.query(`CREATE DATABASE "${name}"`);
      console.log(`created database ${name}`);
    }
  } finally {
    await pool.end();
  }
}
