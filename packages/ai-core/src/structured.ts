import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  type BaseMessage,
  HumanMessage,
  SystemMessage,
  isAIMessage,
} from "@langchain/core/messages";
import type { z } from "zod";
import { logger } from "./logging.js";

/** The model's answer still didn't match the schema after the repair attempt(s). */
export class StructuredOutputError extends Error {
  constructor(
    readonly schemaName: string,
    /** "path: message" lines from the LAST attempt. */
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
  /** Name of the schema/tool sent to the provider, e.g. "Summary". */
  name: string;
  /** Extra attempts after a validation failure, each told what was wrong. Default 1. */
  maxRepairs?: number;
  /**
   * Called after EVERY model response, valid or not, with that call's token
   * usage. Awaited, so the caller can record it durably before anything else
   * happens: a repair that later fails still spent these tokens.
   */
  onUsage?: (usage: LlmUsage) => void | Promise<void>;
  /**
   * Max time for EACH model call (a repair gets its own budget). Past it the
   * call is aborted with a DOMException "TimeoutError", which
   * classifyLlmError treats as retryable. Undefined = no limit (not advised).
   */
  timeoutMs?: number;
}

/** Tokens one LLM call used, as reported by the provider. */
export interface LlmUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/**
 * The provider's own token count, which LangChain normalises into
 * `usage_metadata` on the AI message. (Langfuse reads the same numbers.)
 * Undefined if the provider didn't report usage.
 */
export function readUsage(raw: BaseMessage): LlmUsage | undefined {
  if (!isAIMessage(raw) || !raw.usage_metadata) return undefined;
  const meta = raw.response_metadata as { model_name?: string; model?: string } | undefined;
  return {
    model: meta?.model_name ?? meta?.model ?? "unknown",
    inputTokens: raw.usage_metadata.input_tokens,
    outputTokens: raw.usage_metadata.output_tokens,
  };
}

/**
 * Asks `model` for output matching `schema`, and GUARANTEES the result matches:
 *
 *  1. `withStructuredOutput` tells the provider the shape (as JSON Schema, via
 *     native JSON-Schema mode or a tool call, depending on provider/model).
 *  2. Whatever comes back is validated with the SAME Zod schema. Providers
 *     don't enforce everything (lengths, item counts, `.trim()`), and some
 *     ignore the schema under load, so step 1 alone is not a guarantee.
 *  3. On a validation failure, ask again ONCE, showing the model its previous
 *     answer and the exact problems. Still invalid → StructuredOutputError.
 *     A provider that rejects the answer against the schema itself (Groq's
 *     400 with `failed_generation`) goes through the same repair.
 *
 * Provider errors (429, 5xx, network, timeout) are NOT caught here: they are
 * thrown unchanged, and the caller classifies them with classifyLlmError
 * (retry later vs fail now). See errors.ts.
 */
export async function invokeStructured<T extends Record<string, unknown>>(
  model: BaseChatModel,
  schema: z.ZodType<T>,
  prompt: StructuredPrompt,
  { name, maxRepairs = 1, onUsage, timeoutMs }: InvokeStructuredOptions,
): Promise<T> {
  // includeRaw: on a parse/validation failure LangChain returns
  // { raw, parsed: null } instead of throwing, so we can see what the model sent.
  const structured = model.withStructuredOutput(schema, { name, includeRaw: true });
  const base: BaseMessage[] = [new SystemMessage(prompt.system), new HumanMessage(prompt.user)];

  let messages = base;
  for (let attempt = 1; ; attempt++) {
    // A fresh timeout per call. `structured` is a RunnableSequence, and
    // RunnableSequence.invoke RACES each step against config.signal
    // (@langchain/core runnables/base.js), so the timeout fires even if the
    // provider SDK ignores the signal. (A plain model.invoke only checks it
    // between steps: that's why a Gemini call hung past its timeout in 5.1.)
    const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;

    let candidate: unknown;
    let rawText: string;
    const providerProblems: string[] = [];
    try {
      const { raw, parsed } = await structured.invoke(messages, { signal });
      // Count the tokens BEFORE validating: an invalid answer cost just as much.
      const usage = readUsage(raw);
      if (usage) await onUsage?.(usage);
      else logger().warn({ call: name }, "provider reported no token usage");
      candidate = parsed ?? extractCandidate(raw);
      rawText = raw.text;
    } catch (err) {
      // The provider checked the answer against the schema ITSELF and
      // refused it (see providerSchemaRejection). That is an invalid answer,
      // like one that fails our Zod check below: repair it, don't fail.
      const rejection = providerSchemaRejection(err);
      if (!rejection) throw err; // 429, 5xx, timeout...: the caller classifies it
      // The 400 carries no usage, although the model DID generate the text:
      // those tokens can't be counted (the job's totals are a lower bound).
      logger().warn({ call: name }, "the provider rejected the answer against the schema");
      candidate = parseJsonText(rejection.generation);
      rawText = rejection.generation;
      providerProblems.push(`provider: ${rejection.message}`);
    }

    // OUR schema is the contract. If the provider refused something Zod
    // accepts (its JSON Schema and Zod can differ, e.g. on `.trim()`), the
    // answer is fine as it is: no repair call.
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

/**
 * Groq's strict structured output (json_schema) validates the answer ON ITS
 * SERVER. A mismatch (e.g. a string over `maxLength`) comes back as HTTP 400
 * "Generated JSON does not match the expected schema", with what the model
 * wrote in `failed_generation`. The SDK keeps the body on `err.error`:
 *   { status: 400, error: { error: { message, code, failed_generation } } }
 * Returns the rejected text and Groq's reason, or undefined for any other error.
 *
 * Without this, a 16-character overshoot in one Critic field was a
 * non-retryable `bad_request` that failed the whole job (seen live, 8.2).
 */
export function providerSchemaRejection(
  err: unknown,
): { generation: string; message: string } | undefined {
  const e = err as { status?: unknown; error?: { error?: Record<string, unknown> } } | null;
  const body = e?.error?.error;
  if (e?.status !== 400 || typeof body?.failed_generation !== "string") return undefined;
  const message = typeof body.message === "string" ? body.message : "schema validation failed";
  // Keep Groq's specific part ("jsonschema: '/feedback/0/fix' ... got 316, want 300").
  return { generation: body.failed_generation, message: message.replace(/^.*?Error: /s, "") };
}

/** JSON from a model's text, tolerating a ```json fence. Undefined if it isn't JSON. */
function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  const json = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed)?.[1] ?? trimmed;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/**
 * When LangChain's parser gave up, recover what the model actually sent, so
 * the repair prompt (and the error) can be specific: tool-call arguments, or
 * JSON in the message text.
 */
function extractCandidate(raw: BaseMessage): unknown {
  if (isAIMessage(raw) && raw.tool_calls?.[0]) return raw.tool_calls[0].args;
  // Some models wrap JSON in a ```json fence.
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
