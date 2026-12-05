import { DatabaseUrlSchema, parseEnv } from "@repo/config/env";
import { defineConfig } from "drizzle-kit";
import { z } from "zod";

// drizzle-kit runs from packages/db but .env is at the repo root; a missing file is fine
try {
  process.loadEnvFile("../../.env");
} catch {
  // no .env file: rely on the real environment
}

const env = parseEnv(z.object({ DATABASE_URL: DatabaseUrlSchema }));

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./drizzle",
  casing: "snake_case", // must match the client in src/client.ts
  dbCredentials: { url: env.DATABASE_URL },
  strict: true,
  verbose: true,
});
