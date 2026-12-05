import { defineConfig } from "vitest/config";

/**
 * Unit tests (`pnpm test`): no Postgres, Redis or network. src, plus the
 * load test's pure arithmetic (test/load/load-stats.ts, 10.4).
 * The integration tests (test/integration) have their own config, because
 * they need the test database: see vitest.integration.config.ts.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/load/**/*.test.ts"],
  },
});
