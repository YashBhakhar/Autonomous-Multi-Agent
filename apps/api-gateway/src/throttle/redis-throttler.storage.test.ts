import type { Redis } from "ioredis";
import { describe, expect, it, vi } from "vitest";
import { RedisThrottlerStorage } from "./redis-throttler.storage.js";

// The Lua script itself runs in Redis (verified against the real thing). These
// tests cover the TypeScript around it: key names, arguments, ms → s.
function storageReturning(reply: [number, number, number, number]) {
  const evalMock = vi.fn().mockResolvedValue(reply);
  const storage = new RedisThrottlerStorage({ eval: evalMock } as unknown as Redis);
  return { storage, evalMock };
}

describe("RedisThrottlerStorage", () => {
  it("namespaces both keys by throttler name and passes ttl, limit and block in ms", async () => {
    const { storage, evalMock } = storageReturning([1, 60_000, 0, 0]);
    await storage.increment("abc", 60_000, 5, 60_000, "default");
    expect(evalMock).toHaveBeenCalledWith(
      expect.any(String),
      2,
      "throttle:default:abc:hits",
      "throttle:default:abc:blocked",
      60_000,
      5,
      60_000,
    );
  });

  it("maps an allowed hit, rounding ms left UP to whole seconds", async () => {
    const { storage } = storageReturning([3, 41_200, 0, 0]);
    await expect(storage.increment("k", 60_000, 5, 60_000, "default")).resolves.toEqual({
      totalHits: 3,
      timeToExpire: 42,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
  });

  it("maps a blocked hit, so the guard can send Retry-After in seconds", async () => {
    const { storage } = storageReturning([6, 59_001, 1, 59_001]);
    await expect(storage.increment("k", 60_000, 5, 60_000, "default")).resolves.toMatchObject({
      isBlocked: true,
      timeToBlockExpire: 60,
    });
  });
});
