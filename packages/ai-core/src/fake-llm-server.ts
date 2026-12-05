/**
 * FAULT INJECTION (Phase 5.5): a fake Groq API. It speaks Groq's
 * OpenAI-compatible HTTP API, so the REAL Groq SDK, LangChain and our error
 * handling all run unchanged; only the answers coming back over the network
 * differ. Point the Groq client at it with GROQ_BASE_URL (or `baseUrl`).
 *
 * What it answers depends on a marker in the user message (the research query):
 *   [simulate:429]      first request per query → 429 + Retry-After, then OK
 *   [simulate:500]      first request per query → 503, then OK
 *   [simulate:timeout]  first request per query → never answers, then OK
 *   [simulate:400]      always → 400 invalid_request_error
 *   [simulate:schema]   first request per query → 400 json_validate_failed, as
 *                       Groq's strict mode sends when the answer breaks the
 *                       schema (here: a topic over 80 chars), with the
 *                       answer in `failed_generation`; then OK (the repair)
 *   (no marker)         → OK: a canned, schema-valid Summary
 *
 * Used by `pnpm fake:llm` (manual testing) and `pnpm verify:errors` (automated).
 */
import { type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const FAKE_RETRY_AFTER_SECONDS = 7; // distinct from BullMQ's 2 s / 4 s exponential backoff

export interface FakeLlmServer {
  url: string;
  close(): Promise<void>;
}

interface ChatRequest {
  model?: string;
  messages?: { role: string; content: unknown }[];
}

const clock = () => new Date().toTimeString().slice(0, 8);

const cannedSummary = (query: string) => ({
  topic: "Simulated research topic",
  summary: `A canned summary from the fake LLM server for: ${query.slice(0, 120)}`,
  keyQuestions: [
    "What is the first simulated question?",
    "What is the second simulated question?",
    "What is the third simulated question?",
  ],
});

function okBody(model: string, query: string) {
  const summary = cannedSummary(query);
  return {
    id: `chatcmpl-fake-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: JSON.stringify(summary) },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 111, completion_tokens: 22, total_tokens: 133 },
  };
}

const groqError = (message: string, type: string, code: string) => ({
  error: { message, type, code },
});

export interface FakeLlmOptions {
  /** 0 = any free port. */
  port?: number;
  /** false silences the per-request log line. */
  log?: boolean;
  /**
   * Every answer waits this long first (10.4 load test): a real LLM call takes
   * seconds, and with 0 ms the load test would measure Postgres, not a queue
   * of slow jobs.
   */
  latencyMs?: number;
}

/** Starts the fake on `port` (0 = any free port). `log: false` silences it. */
export function startFakeLlmServer({
  port = 0,
  log = true,
  latencyMs = 0,
}: FakeLlmOptions = {}): Promise<FakeLlmServer> {
  const seen = new Map<string, number>(); // query → requests so far
  const hanging = new Set<ServerResponse>();

  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    req.on("end", () => (latencyMs > 0 ? setTimeout(answer, latencyMs) : answer()));
    function answer(): void {
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(raw || "{}") as ChatRequest;
      const user = body.messages?.find((m) => m.role === "user");
      const query =
        typeof user?.content === "string" ? user.content : JSON.stringify(user?.content);
      const n = (seen.get(query) ?? 0) + 1;
      seen.set(query, n);
      const model = body.model ?? "fake-model";
      const mode = /\[simulate:(\w+)\]/.exec(query)?.[1] ?? "ok";
      const note = (status: number | string) => {
        if (log) console.log(`  [fake-llm ${clock()}] ${mode} request #${n} → ${status}`);
      };
      const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
        note(status);
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(payload));
      };

      if (mode === "400") {
        return send(
          400,
          groqError(
            "'messages.0' : simulated bad request",
            "invalid_request_error",
            "invalid_request",
          ),
        );
      }
      if (n === 1 && mode === "schema") {
        // The body of a real Groq rejection (seen live in 8.2), with the
        // topic made too long (SummarySchema: max 80 characters).
        const tooLong = { ...cannedSummary(query), topic: "Simulated topic ".repeat(6) };
        return send(400, {
          error: {
            message:
              "Generated JSON does not match the expected schema. Please adjust your prompt. " +
              "See 'failed_generation' for more details. Error: jsonschema: '/topic' does not " +
              `validate with /properties/topic/maxLength: maxLength: got ${tooLong.topic.length}, want 80`,
            type: "invalid_request_error",
            code: "json_validate_failed",
            failed_generation: JSON.stringify(tooLong),
          },
        });
      }
      if (n === 1 && mode === "429") {
        return send(
          429,
          groqError(
            `Rate limit reached (simulated). Please try again in ${FAKE_RETRY_AFTER_SECONDS}s.`,
            "tokens",
            "rate_limit_exceeded",
          ),
          { "retry-after": String(FAKE_RETRY_AFTER_SECONDS) },
        );
      }
      if (n === 1 && mode === "500") {
        return send(
          503,
          groqError(
            "Service Unavailable (simulated)",
            "internal_server_error",
            "service_unavailable",
          ),
        );
      }
      if (n === 1 && mode === "timeout") {
        note("no answer (the client's timeout must fire)");
        hanging.add(res);
        return;
      }
      return send(200, okBody(model, query));
    }
  });

  return new Promise((resolve) => {
    server.listen(port, () => {
      const { port: actual } = server.address() as AddressInfo;
      resolve({
        url: `http://localhost:${actual}`,
        close: () =>
          new Promise<void>((done) => {
            for (const res of hanging) res.destroy();
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}
