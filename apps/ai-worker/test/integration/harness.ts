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

// deterministic but meaningless: similar questions aren't close vectors. fine here,
// the keyword half of hybrid search finds the chunks by their words.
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

export interface RunningGateway {
  url: string;
  output: () => string;
  stop(): Promise<void>;
}

// runs the built gateway with an env built from scratch, not inherited: no api key
// reaches it, and it can't pick up the real DATABASE_URL by accident
export async function startGateway(env: {
  databaseUrl: string;
  redisUrl: string;
  extra?: Record<string, string>;
}): Promise<RunningGateway> {
  const port = await freePort();
  const main = fileURLToPath(new URL("../../../api-gateway/dist/main.js", import.meta.url));
  let output = "";
  const child: ChildProcess = spawn(process.execPath, ["--enable-source-maps", main], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      NODE_ENV: "test",
      DATABASE_URL: env.databaseUrl,
      REDIS_URL: env.redisUrl,
      GATEWAY_PORT: String(port),
      NO_COLOR: "1",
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

// restart identity so ids are predictable (the first chunk is id 1)
export async function truncateAll(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ name: string }>(`
    SELECT format('%I.%I', schemaname, tablename) AS name
    FROM pg_tables
    WHERE schemaname IN ('public', 'langgraph') AND tablename <> 'checkpoint_migrations'
  `);
  if (rows.length === 0) return;
  await pool.query(`TRUNCATE ${rows.map((r) => r.name).join(", ")} RESTART IDENTITY CASCADE`);
}

// reads until the server ends the stream, which it does after the terminal event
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
