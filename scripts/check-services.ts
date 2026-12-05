/**
 * Pre-flight check: are Redis, Postgres and pgvector reachable from Windows?
 * Run with `pnpm check:services`. Exits with code 1 if any check fails.
 */
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import { Redis } from "ioredis";
import pg from "pg";

const TIMEOUT_MS = 3000;
const START_HINT =
  "Start the WSL services: wsl -u root -- sh -c 'service postgresql start && service redis-server start'";

type CheckResult = { name: string; ok: boolean; detail: string; hint?: string };

// Node reports "connection refused" as an AggregateError with an EMPTY message
// (it tried both ::1 and 127.0.0.1). Dig out something readable.
function describeError(err: unknown): string {
  if (err instanceof AggregateError && err.errors.length > 0) {
    return describeError(err.errors[0]);
  }
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    return code ? `${code}: ${err.message}` : err.message;
  }
  return String(err);
}

async function checkRedis(url: string): Promise<CheckResult> {
  const redis = new Redis(url, {
    lazyConnect: true, // connect only when we call connect()
    connectTimeout: TIMEOUT_MS,
    retryStrategy: () => null, // fail once, don't keep reconnecting
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false, // don't buffer commands while disconnected
  });
  redis.on("error", () => {}); // errors are reported through the rejected promises below

  try {
    await redis.connect();
    const pong = await redis.ping();
    const info = await redis.info("server");
    const version = /redis_version:(\S+)/.exec(info)?.[1] ?? "unknown";
    return { name: "Redis", ok: pong === "PONG", detail: `PING -> ${pong} (Redis ${version})` };
  } catch (err) {
    return { name: "Redis", ok: false, detail: describeError(err), hint: START_HINT };
  } finally {
    redis.disconnect();
  }
}

// The right hint depends on WHY the connection failed.
function postgresHint(err: unknown, url: string): string {
  const text = describeError(err);
  if (new URL(url).port === "5432") {
    return "Port 5432 is the Windows Postgres (no pgvector). Use port 5433 in DATABASE_URL.";
  }
  if (text.includes("28P01")) return "Wrong user or password in DATABASE_URL.";
  if (text.includes("3D000"))
    return "Database does not exist. Create it: CREATE DATABASE research_engine;";
  return START_HINT; // refused / timed out: the service is most likely not running
}

async function checkPostgres(url: string): Promise<CheckResult[]> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: TIMEOUT_MS });

  try {
    await client.connect();
  } catch (err) {
    return [
      { name: "Postgres", ok: false, detail: describeError(err), hint: postgresHint(err, url) },
      { name: "pgvector", ok: false, detail: "skipped (Postgres unreachable)" },
    ];
  }

  try {
    // Equivalent to `SELECT 1` (proves queries work) but also tells us WHERE we landed.
    const server = await client.query<{ db: string; port: string; version: string }>(
      `SELECT current_database() AS db,
              current_setting('port') AS port,
              current_setting('server_version') AS version`,
    );
    const row = server.rows[0];
    const postgres: CheckResult = row
      ? {
          name: "Postgres",
          ok: true,
          detail: `${row.db} on port ${row.port} (Postgres ${row.version})`,
        }
      : { name: "Postgres", ok: false, detail: "query returned no rows" };

    const ext = await client.query<{ extversion: string }>(
      "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
    );
    const vector = ext.rows[0];
    const pgvector: CheckResult = vector
      ? { name: "pgvector", ok: true, detail: `extension version ${vector.extversion}` }
      : {
          name: "pgvector",
          ok: false,
          detail: "extension not installed in this database",
          hint:
            row?.port === "5432"
              ? "Port 5432 is the Windows Postgres (no pgvector). Use port 5433 in DATABASE_URL."
              : "Run in psql: CREATE EXTENSION vector;",
        };

    return [postgres, pgvector];
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  // Validates ALL variables up front; exits with a readable list if any are wrong.
  const env = loadEnv(coreEnvSchema);

  console.log("Checking local services...\n");

  // Independent checks: run them in parallel.
  const [redis, postgres] = await Promise.all([
    checkRedis(env.REDIS_URL),
    checkPostgres(env.DATABASE_URL),
  ]);
  const results = [redis, ...postgres];

  for (const r of results) {
    console.log(`${r.ok ? "✅" : "❌"} ${r.name.padEnd(9)} ${r.detail}`);
    if (!r.ok && r.hint) console.log(`   -> ${r.hint}`);
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(failed === 0 ? "\nAll services ready." : `\n${failed} check(s) failed.`);
  process.exitCode = failed === 0 ? 0 : 1;
}

await main();
