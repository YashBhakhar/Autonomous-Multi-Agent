import { describe, expect, it } from "vitest";
import { workerEnvSchema } from "./env.js";

// The two core vars every app needs. Not real servers; parsing only.
const core = {
  DATABASE_URL: "postgres://user:pass@localhost:5433/db",
  REDIS_URL: "redis://localhost:6379",
};

describe("workerEnvSchema", () => {
  it("applies the throughput defaults", () => {
    const env = workerEnvSchema.parse(core);
    expect(env).toMatchObject({
      WORKER_CONCURRENCY: 3,
      WORKER_RATE_MAX: 5,
      WORKER_RATE_DURATION_MS: 30_000,
      FAKE_FAILURE_RATE: 0,
    });
  });

  it("coerces strings, because env values are always strings", () => {
    const env = workerEnvSchema.parse({
      ...core,
      WORKER_CONCURRENCY: "2",
      WORKER_RATE_MAX: "10",
      WORKER_RATE_DURATION_MS: "60000",
    });
    expect(env.WORKER_CONCURRENCY).toBe(2);
    expect(env.WORKER_RATE_MAX).toBe(10);
    expect(env.WORKER_RATE_DURATION_MS).toBe(60_000);
  });

  it.each([
    ["WORKER_CONCURRENCY", "0"], // a worker that never runs anything
    ["WORKER_CONCURRENCY", "1.5"],
    ["WORKER_RATE_MAX", "0"],
    ["WORKER_RATE_DURATION_MS", "500"], // a sub-second window is almost certainly a units mistake
  ])("rejects %s=%s", (key, value) => {
    expect(workerEnvSchema.safeParse({ ...core, [key]: value }).success).toBe(false);
  });
});
