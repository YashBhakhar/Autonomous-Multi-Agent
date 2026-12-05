import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb } from "./client.js";

/**
 * The generated SQL migrations (packages/db/drizzle). Resolved from this
 * file, so it works from src/ (tsx, Vitest) and from dist/ alike.
 */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

/**
 * Applies every migration not yet applied to `databaseUrl`, in order. The
 * same SQL files and the same bookkeeping table (drizzle.__drizzle_migrations)
 * as `pnpm db:migrate` (drizzle-kit), but callable from code: the integration
 * tests (10.2) migrate their own database before the suite, and CI (11.4)
 * can do the same. Safe to run again: applied migrations are skipped.
 */
export async function migrateDatabase(databaseUrl: string): Promise<void> {
  const { db, pool } = createDb(databaseUrl, { maxConnections: 1 });
  try {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await pool.end();
  }
}
