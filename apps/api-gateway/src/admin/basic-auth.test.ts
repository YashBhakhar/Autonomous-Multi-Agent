import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { basicAuth, parseBasicAuth } from "./basic-auth.js";

const header = (userPass: string) => `Basic ${Buffer.from(userPass).toString("base64")}`;

function run(authorization: string | undefined) {
  const res = { setHeader: vi.fn(), status: vi.fn(), send: vi.fn() };
  res.status.mockReturnValue(res);
  const next = vi.fn();
  const middleware = basicAuth({ user: "admin", password: "correct horse battery" });
  middleware(
    { headers: { authorization } } as Request,
    res as unknown as Response,
    next as NextFunction,
  );
  return { res, next };
}

describe("parseBasicAuth", () => {
  it("splits at the FIRST colon, so passwords may contain ':'", () => {
    expect(parseBasicAuth(header("admin:a:b"))).toEqual({ user: "admin", password: "a:b" });
  });

  it.each([undefined, "", "Bearer abc", header("no-colon")])("returns null for %j", (value) => {
    expect(parseBasicAuth(value)).toBeNull();
  });
});

describe("basicAuth middleware", () => {
  it("calls next() for the right credentials", () => {
    const { next, res } = run(header("admin:correct horse battery"));
    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it.each([
    ["no header", undefined],
    ["wrong password", header("admin:wrong")],
    ["wrong user", header("root:correct horse battery")],
  ])("answers 401 + WWW-Authenticate for %s", (_label, value) => {
    const { next, res } = run(value);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.setHeader).toHaveBeenCalledWith(
      "WWW-Authenticate",
      expect.stringContaining("Basic realm="),
    );
  });
});
