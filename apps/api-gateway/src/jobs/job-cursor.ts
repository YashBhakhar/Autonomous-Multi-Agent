import { z } from "zod";

/**
 * Phase 9.1: KEYSET pagination for `GET /jobs`.
 *
 * The list is ordered newest first by (created_at, id). A page ends at some
 * row; the next page is "the rows that sort AFTER that row":
 *   WHERE (created_at, id) < (<last created_at>, <last id>)
 * The cursor is that pair, packed into one opaque URL-safe string.
 *
 * Why not OFFSET? `OFFSET 40` makes Postgres read and throw away 40 rows (slow
 * on deep pages), and if a new job arrives while you read page 1, every row
 * shifts down by one: page 2 then starts with a row you already saw.
 * A cursor names a POSITION in the order, so new rows can't shift it.
 *
 * Why is `createdAt` a string with 6 decimals? Postgres stores MICROseconds,
 * but a JS Date only holds MILLIseconds (…38.773252 becomes …38.773). A
 * cursor built from a Date is up to 0.999 ms too EARLY, so the rows created
 * in the rest of that millisecond fall outside `created_at < cursor`, and
 * the next page silently SKIPS them. Measured on 3 rows in one millisecond,
 * pages of 1: the ms cursor showed 1 row, the µs cursor all 3.
 * So the service formats the timestamp in SQL, at full precision.
 */
export interface JobCursor {
  /** created_at in UTC, microsecond precision: 2026-11-24T10:15:03.123456Z */
  createdAt: string;
  id: string;
}

/** The format `to_char(... 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` produces. */
const MICRO_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const invalid = { error: "invalid cursor" };
const JobCursorPayload = z.object({
  createdAt: z.string(invalid).regex(MICRO_ISO, invalid),
  id: z.uuid(invalid),
});

/** base64url: only [A-Za-z0-9_-], so it needs no escaping in a URL. */
export function encodeCursor(cursor: JobCursor): string {
  return Buffer.from(JSON.stringify([cursor.createdAt, cursor.id])).toString("base64url");
}

/**
 * The `cursor` query parameter → { createdAt, id }. Anything else (edited by
 * hand, truncated when copied) is a 400 with one clear message, never a 500
 * from Postgres failing to parse a timestamp.
 */
export const JobCursorSchema = z
  .string()
  .max(200, invalid)
  .transform((value, ctx) => {
    try {
      // Destructuring a non-array (a number, an object) throws: caught below.
      const [createdAt, id] = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
      return { createdAt, id } as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "invalid cursor" });
      return z.NEVER;
    }
  })
  .pipe(JobCursorPayload);
