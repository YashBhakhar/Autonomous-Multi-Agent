import { describe, expect, it } from "vitest";
import { gatewayEnvSchema } from "./env.js";

// Parsing only; nothing connects to these.
const core = {
  DATABASE_URL: "postgres://user:pass@localhost:5433/db",
  REDIS_URL: "redis://localhost:6379",
};
const admin = { ADMIN_USER: "admin", ADMIN_PASSWORD: "a-long-enough-password" };

describe("gatewayEnvSchema: admin credentials", () => {
  it("allows no credentials in development (the dashboard warns instead)", () => {
    expect(gatewayEnvSchema.safeParse(core).success).toBe(true);
  });

  it("accepts both credentials", () => {
    expect(gatewayEnvSchema.safeParse({ ...core, ...admin }).success).toBe(true);
  });

  it("rejects only one of the two", () => {
    expect(gatewayEnvSchema.safeParse({ ...core, ADMIN_USER: "admin" }).success).toBe(false);
  });

  it("rejects a short password", () => {
    expect(gatewayEnvSchema.safeParse({ ...core, ...admin, ADMIN_PASSWORD: "short" }).success).toBe(
      false,
    );
  });

  it("requires credentials in production", () => {
    expect(gatewayEnvSchema.safeParse({ ...core, NODE_ENV: "production" }).success).toBe(false);
    expect(gatewayEnvSchema.safeParse({ ...core, ...admin, NODE_ENV: "production" }).success).toBe(
      true,
    );
  });
});
