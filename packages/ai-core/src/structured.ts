import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  type BaseMessage,
  HumanMessage,
  SystemMessage,
  isAIMessage,
} from "@langchain/core/messages";
import type { z } from "zod";
import { logger } from "./logging.js";

export class StructuredOutputError extends Error {
  constructor(
    readonly schemaName: string,
    // "path: message" lines from the last attempt
    readonly problems: string[],
    readonly attempts: number,
  ) {
    super(
      `${schemaName}: LLM output failed validation after ${attempts} attempt(s): ` +
        problems.slice(0, 5).join("; "),
    );
    this.name = "StructuredOutputError";
  }
}

export interface StructuredPrompt {
  system: string;
  user: string;
}

export interface InvokeStructuredOptions {
  name: string;
  maxRepairs?: number;
  // called (and awaited) after every response, valid or not; failed attempts still cost tokens
  onUsage?: (usage: LlmUsage) => void | Promise<void>;
  // per call, so each repair gets its own budget
  timeoutMs?: number;
}

export interface LlmUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export function readUsage(raw: BaseMessage): LlmUsage | undefined {
  if (!isAIMessage(raw) || !raw.usage_metadata) return undefined;
  const meta = raw.response_metadata as { model_name?: string; model?: string } | undefined;
  return {
    model: meta?.model_name ?? meta?.model ?? "unknown",
    inputTokens: raw.usage_metadata.input_tokens,
    outputTokens: raw.usage_metadata.output_tokens,
  };
}

// providers don't enforce the whole schema (lengths, counts, trim), so re-validate
// with zod and ask for a repair; provider errors are rethrown for the caller to classify
export async function invokeStructured<T extends Record<string, unknown>>(
  model: BaseChatModel,
  schema: z.ZodType<T>,
  prompt: StructuredPrompt,
  { name, maxRepairs = 1, onUsage, timeoutMs }: InvokeStructuredOptions,
): Promise<T> {
  // includeRaw returns { raw, parsed: null } on a parse failure instead of throwing
  const structured = model.withStructuredOutput(schema, { name, includeRaw: true });
  const base: BaseMessage[] = [new SystemMessage(prompt.system), new HumanMessage(prompt.user)];

  let messages = base;
  for (let attempt = 1; ; attempt++) {
    // RunnableSequence races each step against the signal, so this fires even when the
    // provider SDK ignores it (a plain model.invoke can hang past the timeout)
    const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;

    let candidate: unknown;
    let rawText: string;
    const providerProblems: string[] = [];
    try {
      const { raw, parsed } = await structured.invoke(messages, { signal });
      const usage = readUsage(raw);
      if (usage) await onUsage?.(usage);
      else logger().warn({ call: name }, "provider reported no token usage");
      candidate = parsed ?? extractCandidate(raw);
      rawText = raw.text;
    } catch (err) {
      // a provider-side schema rejection is just an invalid answer: repair it
      const rejection = providerSchemaRejection(err);
      if (!rejection) throw err;
      logger().warn({ call: name }, "the provider rejected the answer against the schema");
      candidate = parseJsonText(rejection.generation);
      rawText = rejection.generation;
      providerProblems.push(`provider: ${rejection.message}`);
    }

    // zod is the contract: if the provider rejected something zod accepts, keep it
    const result = schema.safeParse(candidate);
    if (result.success) return result.data;

    const problems =
      candidate === undefined
        ? ["(root): the answer contained no JSON object", ...providerProblems]
        : result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    if (attempt > maxRepairs) throw new StructuredOutputError(name, problems, attempt);

    logger().warn(
      { call: name, repairAttempt: attempt, problems },
      "invalid output, asking for a fix",
    );
    messages = [...base, new HumanMessage(repairPrompt(candidate, rawText, problems))];
  }
}

// groq strict mode validates server-side: 400 with the text in failed_generation.
// treat it as invalid output so it gets repaired instead of failing the job
export function providerSchemaRejection(
  err: unknown,
): { generation: string; message: string } | undefined {
  const e = err as { status?: unknown; error?: { error?: Record<string, unknown> } } | null;
  const body = e?.error?.error;
  if (e?.status !== 400 || typeof body?.failed_generation !== "string") return undefined;
  const message = typeof body.message === "string" ? body.message : "schema validation failed";
  // keep only the specific part, e.g. "jsonschema: '/feedback/0/fix' ... got 316, want 300"
  return { generation: body.failed_generation, message: message.replace(/^.*?Error: /s, "") };
}

function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  const json = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed)?.[1] ?? trimmed;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function extractCandidate(raw: BaseMessage): unknown {
  if (isAIMessage(raw) && raw.tool_calls?.[0]) return raw.tool_calls[0].args;
  return parseJsonText(raw.text);
}

function repairPrompt(candidate: unknown, rawText: string, problems: string[]): string {
  const previous = candidate === undefined ? rawText : JSON.stringify(candidate, null, 2);
  return [
    "Your previous answer did not match the required schema.",
    "",
    "Previous answer:",
    previous.slice(0, 4_000),
    "",
    "Problems:",
    ...problems.map((p) => `- ${p}`),
    "",
    "Answer again with a corrected object that fixes every problem.",
  ].join("\n");
}
