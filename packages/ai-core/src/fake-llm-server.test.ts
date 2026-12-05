import { afterEach, describe, expect, it } from "vitest";
import { type FakeLlmServer, startFakeLlmServer } from "./fake-llm-server.js";

const ask = (server: FakeLlmServer, query: string) =>
  fetch(`${server.url}/openai/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: query }] }),
  });

describe("fake LLM server", () => {
  let server: FakeLlmServer | undefined;
  afterEach(() => server?.close());

  it("answers with a canned completion by default", async () => {
    // No upper bound on the time: "fast" assertions flake when the whole
    // monorepo's tests share the CPU (it failed once under `pnpm test`).
    server = await startFakeLlmServer({ log: false });
    const res = await ask(server, "plain question");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { choices: { message: { content: string } }[] };
    expect(JSON.parse(body.choices[0]!.message.content)).toHaveProperty("topic");
  });

  it("waits latencyMs before answering (10.4: jobs as slow as real LLM calls)", async () => {
    server = await startFakeLlmServer({ log: false, latencyMs: 200 });
    const started = performance.now();
    const res = await ask(server, "plain question");
    expect(res.status).toBe(200);
    // A little slack below 200: timers can fire ~1 ms early.
    expect(performance.now() - started).toBeGreaterThanOrEqual(195);
  });

  it("still applies the fault markers after the delay", async () => {
    server = await startFakeLlmServer({ log: false, latencyMs: 20 });
    expect((await ask(server, "q [simulate:429]")).status).toBe(429);
    expect((await ask(server, "q [simulate:429]")).status).toBe(200);
  });
});
