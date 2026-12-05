import { defineConfig } from "vitest/config";

/**
 * Integration tests (`pnpm test:integration`, Phase 10.2): the real gateway,
 * worker wiring, Postgres (research_engine_test) and Redis (DB 1), with a
 * fake LLM. Needs WSL Postgres and Redis running.
 */
export default defineConfig({
  test: {
    include: ["test/integration/**/*.test.ts"],
    // Creates and migrates the test database once, before any file.
    globalSetup: ["test/integration/global-setup.ts"],
    // One database and one Redis index for everything: files must not run
    // at the same time, or one test's TRUNCATE would hit another's rows.
    fileParallelism: false,
    // Starting the gateway process and running a job take seconds, not ms.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
