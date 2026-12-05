import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export interface BasicAuthCredentials {
  user: string;
  password: string;
}

// Hash both sides first: timingSafeEqual needs equal lengths, and comparing
// fixed-length digests also hides the length of the real password.
const digest = (value: string) => createHash("sha256").update(value).digest();
const sameSecret = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

/** Parses `Authorization: Basic base64(user:password)`. Null if absent or malformed. */
export function parseBasicAuth(header: string | undefined): BasicAuthCredentials | null {
  const match = /^Basic\s+(\S+)$/i.exec(header ?? "");
  if (!match) return null;
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":"); // the password may contain ':', the user may not
  if (colon < 0) return null;
  return { user: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

/**
 * Express middleware for HTTP Basic auth. On a missing or wrong password it
 * answers 401 with `WWW-Authenticate`, which makes the browser show its own
 * login prompt. That's enough for an internal tool used over HTTPS.
 */
export function basicAuth(expected: BasicAuthCredentials, realm = "admin") {
  return (req: Request, res: Response, next: NextFunction) => {
    const given = parseBasicAuth(req.headers.authorization);
    if (given) {
      // Compare BOTH before deciding, so the timing doesn't reveal which one was wrong.
      const userOk = sameSecret(given.user, expected.user);
      const passwordOk = sameSecret(given.password, expected.password);
      if (userOk && passwordOk) return next();
    }
    res.setHeader("WWW-Authenticate", `Basic realm="${realm}", charset="UTF-8"`);
    res.status(401).send("Authentication required");
  };
}
