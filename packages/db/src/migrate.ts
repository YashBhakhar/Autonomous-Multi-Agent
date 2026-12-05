import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb } from "./client.js";

// resolved from this file so it works from both src/ and dist/
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

// same files and bookkeeping table as drizzle-kit migrate; already-applied migrations are skipped
export async function migrateDatabase(databaseUrl: string): Promise<void> {
  const { db, pool } = createDb(databaseUrl, { maxConnections: 1 });
  try {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await pool.end();
  }
}
