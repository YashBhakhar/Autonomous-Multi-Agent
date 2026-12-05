import { describe, expect, it } from "vitest";
import { z } from "zod";

import { EnvValidationError, coreEnvSchema, parseEnv } from "./env.js";

const valid = {
  DATABASE_URL: "postgresql://postgres:postgres@localhost:5433/research_engine",
  REDIS_URL: "redis://localhost:6379",
};

function problemsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (err) {
    if (err instanceof EnvValidationError) return err.problems;
    throw err;
  }
  throw new Error("expected EnvValidationError");
}

describe("parseEnv", () => {
  it("returns typed values and applies defaults", () => {
    const env = parseEnv(coreEnvSchema, valid);
    expect(env.DATABASE_URL).toBe(valid.DATABASE_URL);
    expect(env.NODE_ENV).toBe("development"); // default
  });

  it("reports a missing variable by name", () => {
    const problems = problemsOf(() => parseEnv(coreEnvSchema, { REDIS_URL: valid.REDIS_URL }));
    expect(problems).toEqual(["DATABASE_URL: is missing"]);
  });

  it("treats an empty value as missing", () => {
    const problems = problemsOf(() => parseEnv(coreEnvSchema, { ...valid, DATABASE_URL: "  " }));
    expect(problems).toEqual(["DATABASE_URL: is missing"]);
  });

  it("reports ALL problems at once, not just the first", () => {
    const problems = problemsOf(() =>
      parseEnv(coreEnvSchema, { DATABASE_URL: "mysql://x", NODE_ENV: "prod" }),
    );
    expect(problems).toHaveLength(3);
    expect(problems).toContain("DATABASE_URL: must be a postgresql:// URL");
    expect(problems).toContain("REDIS_URL: is missing");
  });

  it("never includes secret values in the error message", () => {
    const secret = "postgresql://user:SUPER_SECRET@host:5433/db";
    try {
      parseEnv(coreEnvSchema, { DATABASE_URL: secret });
    } catch (err) {
      expect((err as Error).message).not.toContain("SUPER_SECRET");
    }
  });

  it("lets an app extend the core schema with its own fields", () => {
    const gatewaySchema = coreEnvSchema.extend({ PORT: z.coerce.number().int().default(3001) });
    const env = parseEnv(gatewaySchema, { ...valid, PORT: "4000" });
    expect(env.PORT).toBe(4000); // coerced from string to number
  });
});
