import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { invokeStructured } from "./structured.js";
import { ScriptedChatModel } from "./testing.js";
import { jobTraceId, langfuseCallbacks, traceJob, traceStep } from "./tracing.js";

// Same wiring as initTracing(), but spans are kept in memory instead of sent.
const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
provider.register();
afterAll(() => provider.shutdown());
beforeEach(() => exporter.reset());

const JOB_ID = "9929b233-1b17-4344-b3be-2b5d3cd5b3a4";
const Schema = z.object({ answer: z.string() });

const byName = (spans: ReadableSpan[], name: string) => {
  const span = spans.find((s) => s.name === name);
  if (!span) throw new Error(`no span "${name}" in [${spans.map((s) => s.name).join(", ")}]`);
  return span;
};
const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;

describe("jobTraceId", () => {
  it("is the UUID without dashes: 32 lowercase hex chars (W3C trace id)", () => {
    expect(jobTraceId(JOB_ID)).toBe("9929b2331b174344b3be2b5d3cd5b3a4");
    expect(jobTraceId(JOB_ID.toUpperCase())).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("traceJob + traceStep + LLM callback", () => {
  it("nests job → step → LLM generation in ONE trace whose id is the job id", async () => {
    const model = new ScriptedChatModel({
      responses: [JSON.stringify({ answer: "42" })],
      callbacks: langfuseCallbacks(),
    });

    await traceJob(JOB_ID, { name: "research-job", input: { query: "q" } }, () =>
      traceStep("researcher", () =>
        invokeStructured(model, Schema, { system: "s", user: "u" }, { name: "Answer" }),
      ),
    );
    await provider.forceFlush();

    const spans = exporter.getFinishedSpans();
    const job = byName(spans, "research-job");
    const step = byName(spans, "researcher");
    const llm = spans.find(
      (s) => s !== job && s !== step && parentOf(s) === step.spanContext().spanId,
    );

    // One trace, and it's the job's.
    expect(new Set(spans.map((s) => s.spanContext().traceId))).toEqual(
      new Set([jobTraceId(JOB_ID)]),
    );
    // Parent links: step under job, the LLM call under the step.
    expect(parentOf(step)).toBe(job.spanContext().spanId);
    expect(llm, `LLM span missing; spans: ${spans.map((s) => s.name).join(", ")}`).toBeDefined();
    // The callback marks it as a Langfuse "generation" (an LLM call).
    expect(llm!.attributes["langfuse.observation.type"]).toBe("generation");
  });

  it("marks a failing step and its job as ERROR, and still rethrows", async () => {
    const run = traceJob(JOB_ID, { name: "research-job" }, () =>
      traceStep("analyst", () => Promise.reject(new Error("provider 503"))),
    );
    await expect(run).rejects.toThrow("provider 503");

    for (const name of ["analyst", "research-job"]) {
      const span = byName(exporter.getFinishedSpans(), name);
      expect(span.attributes["langfuse.observation.level"]).toBe("ERROR");
      expect(span.attributes["langfuse.observation.status_message"]).toBe("provider 503");
    }
  });

  it("puts a retry of the same job into the same trace", async () => {
    for (const attempt of ["1", "2"]) {
      await traceJob(JOB_ID, { name: "research-job", metadata: { attempt } }, async () => {});
    }
    const traceIds = exporter.getFinishedSpans().map((s) => s.spanContext().traceId);
    expect(traceIds).toEqual([jobTraceId(JOB_ID), jobTraceId(JOB_ID)]);
  });
});
