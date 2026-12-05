import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema/index.js";

export interface CreateDbOptions {
  maxConnections?: number;
}

// one per process: a client per request would exhaust Postgres connections
export function createDb(databaseUrl: string, options: CreateDbOptions = {}) {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: options.maxConnections ?? 10,
  });

  const db = drizzle(pool, {
    schema,
    // must match `casing` in drizzle.config.ts
    casing: "snake_case",
  });

  return { db, pool };
}

export type Database = ReturnType<typeof createDb>["db"];
