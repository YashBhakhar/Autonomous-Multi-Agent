import { describe, expect, it } from "vitest";
import {
  bar,
  countStatuses,
  limiterViolation,
  percentile,
  throughputCeilings,
} from "./load-stats.js";

describe("percentile", () => {
  it("uses the nearest rank", () => {
    const values = [5, 1, 4, 2, 3];
    expect(percentile(values, 50)).toBe(3);
    expect(percentile(values, 95)).toBe(5);
    expect(percentile(values, 0)).toBe(1);
    expect(percentile([], 50)).toBeNull();
  });
});

describe("limiterViolation (BullMQ's fixed window)", () => {
  const second = 1000;

  it("accepts max starts per window, back to back", () => {
    // 3 per second: 3 at t=0, 3 at t=1.0 s, 3 at t=2.0 s.
    const starts = [0, 1, 2, 1000, 1001, 1002, 2000, 2001, 2002];
    expect(limiterViolation(starts, 3, second, 0)).toBeNull();
  });

  it("accepts 2 × max inside one duration when it spans a window edge", () => {
    // 3 at the END of window 1 and 3 at the START of window 2: 6 starts within
    // 200 ms, which a sliding-window check would wrongly flag.
    const starts = [0, 900, 950, 1000, 1050, 1100];
    expect(limiterViolation(starts, 3, second, 0)).toBeNull();
  });

  it("flags a start the limiter should have held back", () => {
    const starts = [0, 10, 20, 30]; // 4 starts in the first window, max 3
    expect(limiterViolation(starts, 3, second, 0)).toEqual({ at: 30, started: 4, allowed: 3 });
  });

  it("ignores the order the events arrived in, and an empty run", () => {
    expect(limiterViolation([1000, 0, 1, 2], 3, second, 0)).toBeNull();
    expect(limiterViolation([], 3, second)).toBeNull();
  });
});

describe("throughputCeilings", () => {
  it("names the limiter when it is the lower ceiling", () => {
    // limiter 15 per 5 s = 3/s; concurrency 5 / 1.1 s ≈ 4.5/s
    const c = throughputCeilings({
      concurrency: 5,
      rateMax: 15,
      rateDurationMs: 5000,
      processingMs: 1100,
    });
    expect(c.limiter).toBe(3);
    expect(c.concurrency).toBeCloseTo(4.545, 2);
    expect(c.bottleneck).toBe("limiter");
  });

  it("names concurrency when the limiter is generous (Little's law)", () => {
    const c = throughputCeilings({
      concurrency: 5,
      rateMax: 1000,
      rateDurationMs: 1000,
      processingMs: 1000,
    });
    expect(c.concurrency).toBe(5);
    expect(c.bottleneck).toBe("concurrency");
  });
});

describe("bar and countStatuses", () => {
  it("draws a proportional bar", () => {
    expect(bar(5, 10, 10)).toBe("█████·····");
    expect(bar(0, 0, 4)).toBe("····");
    expect(bar(20, 10, 4)).toBe("████");
  });

  it("counts statuses", () => {
    expect(countStatuses([202, 429, 429, 202, 429])).toEqual({ "202": 2, "429": 3 });
  });
});
