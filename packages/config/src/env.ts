import { z } from "zod";

export const DatabaseUrlSchema = z.url({
  protocol: /^postgres(ql)?$/,
  error: "must be a postgresql:// URL",
});

export const RedisUrlSchema = z.url({
  protocol: /^rediss?$/,
  error: "must be a redis:// URL",
});

export const NodeEnvSchema = z.enum(["development", "test", "production"]).default("development");

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const coreEnvSchema = z.object({
  NODE_ENV: NodeEnvSchema,
  DATABASE_URL: DatabaseUrlSchema,
  REDIS_URL: RedisUrlSchema,
  // unset: info (warn when NODE_ENV=test)
  LOG_LEVEL: z.enum(LOG_LEVELS).optional(),
  // unset: pretty in development, json elsewhere
  LOG_FORMAT: z.enum(["json", "pretty"]).optional(),
});
export type CoreEnv = z.infer<typeof coreEnvSchema>;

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

// never put values in the error, they may be secrets
export function parseEnv<T extends z.ZodType>(
  schema: T,
  source: EnvSource = process.env,
): z.output<T> {
  // `KEY=` in .env gives "", treat it as unset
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
