import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { Embedder } from "@repo/ai-core";
import type { JobEventMessage } from "@repo/shared-types";
import { JobEventMessageSchema } from "@repo/shared-types";
import type { createDb } from "@repo/db";

type Pool = ReturnType<typeof createDb>["pool"];

/*
 * The building blocks of the integration tests (10.2): the real gateway as a
 * child process, a fake embedder, a clean slate between tests, and an SSE
 * client. The fake MODEL is ScriptedChatModel from @repo/ai-core/testing.
 */

// --- Fake embeddings ------------------------------------------------------------

/**
 * Deterministic 768-dim unit vectors from a hash of the text: the same text
 * always gives the same vector, and different texts different ones. No
 * meaning (similar questions are NOT close), which is fine here: the pipeline
 * needs vectors of the right shape, and the keyword half of hybrid search
 * finds the chunks by their words.
 */
export function createFakeEmbedder(): Embedder {
  const vector = (text: string): number[] => {
    let seed = 2166136261; // FNV-1a over the text, then a xorshift stream
    for (let i = 0; i < text.length; i++) seed = Math.imul(seed ^ text.charCodeAt(i), 16777619);
    const values = Array.from({ length: 768 }, () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 4294967295 - 0.5;
    });
    const norm = Math.hypot(...values);
    return values.map((v) => v / norm);
  };
  return {
    model: "fake-embedding-768",
    embedDocuments: async (docs) => docs.map((d) => vector(d.text)),
    embedQuery: async (text) => vector(text),
    embedQueries: async (texts) => texts.map(vector),
  };
}

// --- The gateway, as a real process ------------------------------------------------

export interface RunningGateway {
  url: string;
  /** Everything it printed: shown when a test fails. */
  output: () => string;
  stop(): Promise<void>;
}

/**
 * Starts the BUILT gateway (apps/api-gateway/dist/main.js, the same file
 * `pnpm dev:gateway` runs) on a free port, against the test database and
 * Redis index. Its environment is built here from scratch, NOT inherited: no
 * API key reaches it (so its semantic cache is off and nothing can call
 * Gemini), and it can't pick up the real DATABASE_URL by accident.
 */
export async function startGateway(env: {
  databaseUrl: string;
  redisUrl: string;
  /** More gateway settings, e.g. JOBS_RATE_LIMIT (the 10.4 load test). */
  extra?: Record<string, string>;
}): Promise<RunningGateway> {
  const port = await freePort();
  const main = fileURLToPath(new URL("../../../api-gateway/dist/main.js", import.meta.url));
  let output = "";
  const child: ChildProcess = spawn(process.execPath, ["--enable-source-maps", main], {
    env: {
      // Only what Node needs to run on Windows/Linux, plus the gateway's config.
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      NODE_ENV: "test",
      DATABASE_URL: env.databaseUrl,
      REDIS_URL: env.redisUrl,
      GATEWAY_PORT: String(port),
      NO_COLOR: "1", // readable output when a failing test prints it
      ...env.extra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (output += d.toString()));
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`gateway exited with ${child.exitCode} before listening:\n${output}`);
    }
    try {
      if ((await fetch(`${url}/jobs`)).ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      child.kill();
      throw new Error(`gateway didn't start within 30 s:\n${output}`);
    }
    await sleep(200);
  }

  return {
    url,
    output: () => output,
    async stop() {
      if (child.exitCode === null) child.kill();
      await exited;
    },
  };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- A clean slate between tests ---------------------------------------------------

/**
 * Empties every table (ours and LangGraph's checkpoints) and resets the id
 * sequences, so each test starts from nothing and ids are predictable (the
 * first chunk is id 1). One TRUNCATE for all tables: faster than DELETE, and
 * CASCADE handles the foreign keys. The migration bookkeeping tables are kept.
 */
export async function truncateAll(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ name: string }>(`
    SELECT format('%I.%I', schemaname, tablename) AS name
    FROM pg_tables
    WHERE schemaname IN ('public', 'langgraph') AND tablename <> 'checkpoint_migrations'
  `);
  if (rows.length === 0) return;
  await pool.query(`TRUNCATE ${rows.map((r) => r.name).join(", ")} RESTART IDENTITY CASCADE`);
}

// --- An SSE client ---------------------------------------------------------------------

/**
 * Opens `GET /jobs/:id/stream` the way a browser's EventSource does and
 * collects every event until the SERVER ends the stream (it does after the
 * terminal event). Each `data:` line is validated with the same schema the
 * gateway publishes with. Heartbeat comments are ignored.
 */
export async function readEventStream(url: string, timeoutMs = 30_000): Promise<JobEventMessage[]> {
  const res = await fetch(url, {
    headers: { accept: "text/event-stream" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok || !res.body) throw new Error(`stream answered ${res.status}`);
  if (!res.headers.get("content-type")?.startsWith("text/event-stream")) {
    throw new Error(`not an event stream: ${res.headers.get("content-type")}`);
  }

  const messages: JobEventMessage[] = [];
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    // Events are separated by a blank line.
    let end: number;
    while ((end = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let id: string | undefined;
      let data = "";
      for (const line of frame.split("\n")) {
        if (line.startsWith("id:")) id = line.slice(3).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
        // ":" lines are comments (heartbeats)
      }
      if (id !== undefined && data) {
        messages.push(JobEventMessageSchema.parse({ id: Number(id), event: JSON.parse(data) }));
      }
    }
  }
  return messages;
}
