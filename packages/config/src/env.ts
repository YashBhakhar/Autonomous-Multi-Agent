import { z } from "zod";

// ---------------------------------------------------------------------------
// Reusable field schemas. Each app builds its own env schema from these plus
// its app-specific fields (e.g. PORT for the gateway).
// ---------------------------------------------------------------------------

export const DatabaseUrlSchema = z.url({
  protocol: /^postgres(ql)?$/,
  error: "must be a postgresql:// URL",
});

export const RedisUrlSchema = z.url({
  protocol: /^rediss?$/,
  error: "must be a redis:// URL",
});

export const NodeEnvSchema = z.enum(["development", "test", "production"]).default("development");

/** pino's levels, most to least severe; `silent` logs nothing. */
export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Variables every backend service (gateway, worker, scripts) needs. */
export const coreEnvSchema = z.object({
  NODE_ENV: NodeEnvSchema,
  DATABASE_URL: DatabaseUrlSchema,
  REDIS_URL: RedisUrlSchema,
  // --- Logging (Phase 11.3) ---
  // Unset = `info` (`warn` under NODE_ENV=test, so test output stays readable).
  LOG_LEVEL: z.enum(LOG_LEVELS).optional(),
  // json = one JSON object per line, for log tools; pretty = for humans.
  // Unset = pretty in development, json everywhere else.
  LOG_FORMAT: z.enum(["json", "pretty"]).optional(),
});
export type CoreEnv = z.infer<typeof coreEnvSchema>;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

type EnvSource = Record<string, string | undefined>;

export class EnvValidationError extends Error {
  constructor(readonly problems: string[]) {
    super(
      [
        "Invalid environment configuration:",
        ...problems.map((p) => `  - ${p}`),
        "Check your .env file (copy .env.example to .env if it doesn't exist).",
      ].join("\n"),
    );
    this.name = "EnvValidationError";
  }
}

/**
 * Validates `source` against `schema` and returns the typed result.
 * Throws EnvValidationError listing EVERY problem. Never includes the values,
 * because they may be secrets.
 */
export function parseEnv<T extends z.ZodType>(
  schema: T,
  source: EnvSource = process.env,
): z.output<T> {
  // `KEY=` in a .env file gives "", which should count as "not set".
  const cleaned = Object.fromEntries(
    Object.entries(source).filter(([, value]) => value !== undefined && value.trim() !== ""),
  );

  const result = schema.safeParse(cleaned);
  if (result.success) return result.data;

  const problems = result.error.issues.map((issue) => {
    const key = issue.path.join(".") || "(root)";
    return cleaned[key] === undefined ? `${key}: is missing` : `${key}: ${issue.message}`;
  });
  throw new EnvValidationError(problems);
}

/**
 * For app entry points: like parseEnv, but on failure prints the problems and
 * exits the process with code 1 (no stack trace, nothing else runs).
 */
export function loadEnv<T extends z.ZodType>(
  schema: T,
  source: EnvSource = process.env,
): z.output<T> {
  try {
    return parseEnv(schema, source);
  } catch (err) {
    if (err instanceof EnvValidationError) {
      console.error(`\n❌ ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}
