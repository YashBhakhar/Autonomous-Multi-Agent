import { z } from "zod";

export interface JobCursor {
  // keep microseconds as a string: a JS Date truncates to ms and the next page would skip rows
  createdAt: string;
  id: string;
}

// matches to_char(... 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
const MICRO_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const invalid = { error: "invalid cursor" };
const JobCursorPayload = z.object({
  createdAt: z.string(invalid).regex(MICRO_ISO, invalid),
  id: z.uuid(invalid),
});

export function encodeCursor(cursor: JobCursor): string {
  return Buffer.from(JSON.stringify([cursor.createdAt, cursor.id])).toString("base64url");
}

// a bad cursor must be a 400 here, not a 500 from postgres parsing the timestamp
export const JobCursorSchema = z
  .string()
  .max(200, invalid)
  .transform((value, ctx) => {
    try {
      const [createdAt, id] = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
      return { createdAt, id } as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "invalid cursor" });
      return z.NEVER;
    }
  })
  .pipe(JobCursorPayload);
