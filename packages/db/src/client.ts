import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema/index.js";

export interface CreateDbOptions {
  /** Max open connections in the pool. Each app process gets its own pool. */
  maxConnections?: number;
}

/**
 * Creates a connection pool and a typed Drizzle client on top of it.
 *
 * Call this ONCE per process (at app startup) and share the result. Creating
 * a client per request would open a new pool each time and exhaust Postgres
 * connections.
 *
 * Returns the pool too, so the app can `await pool.end()` on shutdown.
 */
export function createDb(databaseUrl: string, options: CreateDbOptions = {}) {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: options.maxConnections ?? 10,
  });

  const db = drizzle(pool, {
    schema,
    // Write camelCase in TypeScript (`createdAt`), get snake_case in SQL
    // (`created_at`). Must match `casing` in drizzle.config.ts.
    casing: "snake_case",
  });

  return { db, pool };
}

/** The Drizzle client type, for passing `db` into services and repositories. */
export type Database = ReturnType<typeof createDb>["db"];
