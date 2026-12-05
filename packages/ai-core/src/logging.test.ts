import { trace } from "@opentelemetry/api";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { afterAll, describe, expect, it } from "vitest";
import { createLogger, jobLogFields, loggerOptions, withLogContext } from "./logging.js";
import { traceJob } from "./tracing.js";

// A registered provider = an active-span context manager, as in the worker
// with tracing on (spans go nowhere: no processor).
const provider = new NodeTracerProvider();
provider.register();
afterAll(() => provider.shutdown());

const JOB_ID = "9929b233-1b17-4344-b3be-2b5d3cd5b3a4";
const TRACE_ID = "9929b2331b174344b3be2b5d3cd5b3a4";

/** A logger that writes JSON lines into an array instead of stdout. */
function captured(level: "info" | "debug" = "info") {
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({
    service: "test-service",
    level,
    destination: { write: (line: string) => lines.push(JSON.parse(line)) },
  });
  return { log, lines };
}

describe("structured log lines", () => {
  it("are JSON with an ISO time, a level name and the service", () => {
    const { log, lines } = captured();
    log.info({ step: "analyst" }, "step started");
    expect(lines[0]).toMatchObject({
      level: "info",
      service: "test-service",
      step: "analyst",
      msg: "step started",
    });
    expect(lines[0]!.time).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(lines[0]).not.toHaveProperty("pid"); // the platform adds host/pid, not us
  });

  it("carry jobId and its traceId inside a job's log context, across awaits", async () => {
    const { log, lines } = captured();
    await withLogContext({ jobId: JOB_ID, attempt: 2 }, async () => {
      log.info("before the await");
      await new Promise((r) => setTimeout(r, 5));
      log.info("after the await");
    });
    log.info("outside any job");
    expect(lines[0]).toMatchObject({ jobId: JOB_ID, traceId: TRACE_ID, attempt: 2 });
    expect(lines[1]).toMatchObject({ jobId: JOB_ID, traceId: TRACE_ID, attempt: 2 });
    expect(lines[2]).not.toHaveProperty("jobId");
    expect(lines[2]).not.toHaveProperty("traceId");
  });

  it("keep concurrent jobs apart (each async chain has its own context)", async () => {
    const { log, lines } = captured();
    const other = "11111111-2222-3333-4444-555555555555";
    await Promise.all([
      withLogContext({ jobId: JOB_ID }, async () => {
        await new Promise((r) => setTimeout(r, 10));
        log.info("a");
      }),
      withLogContext({ jobId: other }, async () => {
        log.info("b");
      }),
    ]);
    expect(lines.find((l) => l.msg === "a")).toMatchObject({ jobId: JOB_ID });
    expect(lines.find((l) => l.msg === "b")).toMatchObject({ jobId: other });
  });

  it("take traceId from the active OpenTelemetry span when there is one", async () => {
    const { log, lines } = captured();
    // traceJob's span has the job's trace id: the line agrees with Langfuse.
    await traceJob(JOB_ID, { name: "t" }, async () => log.info("inside traceJob"));
    // Any other span: its own trace id wins over nothing.
    trace.getTracer("t").startActiveSpan("other", (span) => {
      log.info("inside another span");
      span.end();
    });
    expect(lines[0]!.traceId).toBe(TRACE_ID);
    expect(lines[1]!.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(lines[1]).not.toHaveProperty("jobId");
  });

  it("never show secrets, at the top level or one level down", () => {
    const { log, lines } = captured();
    log.info({ apiKey: "gsk_SECRET", config: { password: "hunter2" } }, "configured");
    log.info({ req: { headers: { authorization: "Bearer SECRET", accept: "*/*" } } }, "req");
    const text = JSON.stringify(lines);
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("hunter2");
    expect(lines[1]).toMatchObject({ req: { headers: { accept: "*/*" } } });
  });
});

describe("jobLogFields and defaults", () => {
  it("gives a job's fields for lines written outside its context", () => {
    expect(jobLogFields(JOB_ID)).toEqual({ jobId: JOB_ID, traceId: TRACE_ID });
  });

  it("defaults to info, and to warn under tests", () => {
    expect(loggerOptions({ service: "s", nodeEnv: "development" }).level).toBe("info");
    expect(loggerOptions({ service: "s", nodeEnv: "test" }).level).toBe("warn");
    expect(loggerOptions({ service: "s", nodeEnv: "test", level: "debug" }).level).toBe("debug");
  });
});
