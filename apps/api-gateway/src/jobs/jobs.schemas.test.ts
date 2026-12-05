import { describe, expect, it } from "vitest";
import { encodeCursor, JobCursorSchema } from "./job-cursor.js";
import { JobIdParamSchema, LastEventIdSchema, ListJobsQuerySchema } from "./jobs.schemas.js";

const UUID = "00000000-0000-4000-8000-000000000001";

describe("ListJobsQuerySchema", () => {
  it("defaults limit to 20 when absent", () => {
    expect(ListJobsQuerySchema.parse({})).toEqual({ limit: 20 });
  });

  it("coerces the query-string value to a number", () => {
    expect(ListJobsQuerySchema.parse({ limit: "5" })).toEqual({ limit: 5 });
  });

  it.each(["0", "101", "abc", "2.5"])("rejects limit=%s", (limit) => {
    expect(ListJobsQuerySchema.safeParse({ limit }).success).toBe(false);
  });

  // 9.1 filters
  it("accepts a known status and rejects an unknown one", () => {
    expect(ListJobsQuerySchema.parse({ status: "failed" }).status).toBe("failed");
    expect(ListJobsQuerySchema.safeParse({ status: "paused" }).success).toBe(false);
  });

  it("trims q, and treats a blank search box as no filter", () => {
    expect(ListJobsQuerySchema.parse({ q: "  pgvector " }).q).toBe("pgvector");
    expect(ListJobsQuerySchema.parse({ q: "   " }).q).toBeUndefined();
    expect(ListJobsQuerySchema.safeParse({ q: "x".repeat(201) }).success).toBe(false);
  });

  it("decodes a cursor made by encodeCursor", () => {
    const cursor = { createdAt: "2026-11-24T10:15:03.123456Z", id: UUID };
    expect(ListJobsQuerySchema.parse({ cursor: encodeCursor(cursor) }).cursor).toEqual(cursor);
  });
});

describe("JobCursorSchema", () => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

  it.each([
    ["not base64 JSON", "!!!"],
    ["a JSON object, not a pair", encode({ createdAt: "x", id: UUID })],
    ["a millisecond timestamp (would skip rows)", encode(["2026-11-24T10:15:03.123Z", UUID])],
    ["a timestamp with SQL in it", encode(["2026-11-24'; drop table jobs; --", UUID])],
    ["an id that isn't a uuid", encode(["2026-11-24T10:15:03.123456Z", "42"])],
    ["a cursor that is too long", "a".repeat(201)],
  ])("rejects %s with one message", (_label, value) => {
    const result = JobCursorSchema.safeParse(value);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.message)).toContain("invalid cursor");
  });
});

describe("JobIdParamSchema", () => {
  it("accepts a UUID and rejects anything else", () => {
    expect(JobIdParamSchema.safeParse("00000000-0000-4000-8000-000000000001").success).toBe(true);
    expect(JobIdParamSchema.safeParse("abc").success).toBe(false);
  });
});

describe("LastEventIdSchema", () => {
  it("reads the header as a number", () => {
    expect(LastEventIdSchema.parse("17")).toBe(17);
  });

  it("falls back to 0 (replay everything) when missing or invalid", () => {
    for (const value of [undefined, "", "abc", "-3", "1.5"]) {
      expect(LastEventIdSchema.parse(value)).toBe(0);
    }
  });
});
