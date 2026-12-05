// Config for the drizzle-kit CLI (generate / migrate / studio).
// It is NOT part of the runtime package: apps use src/client.ts instead.
import { DatabaseUrlSchema, parseEnv } from "@repo/config/env";
import { defineConfig } from "drizzle-kit";
import { z } from "zod";

// drizzle-kit runs from packages/db, but .env lives at the repo root.
// Node's built-in loader; it does not overwrite variables already set, and a
// missing file is fine (e.g. CI, where the variables come from the environment).
try {
  process.loadEnvFile("../../.env");
} catch {
  // no .env file: rely on the real environment
}

const env = parseEnv(z.object({ DATABASE_URL: DatabaseUrlSchema }));

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./drizzle", // generated SQL migrations + snapshots (commit these)
  casing: "snake_case", // must match the client in src/client.ts
  dbCredentials: { url: env.DATABASE_URL },
  strict: true, // ask for confirmation before running risky statements
  verbose: true, // print the SQL it runs
});
