import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/integration/**/*.test.ts"],
    globalSetup: ["test/integration/global-setup.ts"],
    // one test db and redis index for everything, so files must run serially
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
