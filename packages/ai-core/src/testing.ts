import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import type { z } from "zod";

/** Token usage every ScriptedChatModel reply reports, like a real provider would. */
export const SCRIPTED_USAGE = { model: "scripted-model", inputTokens: 100, outputTokens: 20 };

/**
 * TEST DOUBLE for code that calls `invokeStructured`. Import it from
 * "@repo/ai-core/testing" (never from app code).
 *
 * Replies with the given strings in order, like a real model, and mimics
 * LangChain's `withStructuredOutput(schema, { includeRaw: true })`: `parsed`
 * is the validated object, or null when the reply isn't valid JSON for the
 * schema. Every prompt it receives is recorded in `prompts`. Every reply
 * carries SCRIPTED_USAGE as its token usage.
 */
export class ScriptedChatModel extends FakeListChatModel {
  prompts: string[] = [];
  /**
   * Call number (0-based) → error to THROW instead of replying, like a
   * provider error. Scripted `responses` are used by the other calls, in order.
   */
  failures = new Map<number, unknown>();

  // The real method has many overloads; only this shape is used.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override withStructuredOutput(schema: any): any {
    return RunnableLambda.from(async (messages: BaseMessage[]) => {
      const call = this.prompts.length;
      this.prompts.push(messages.map((m) => m.text).join("\n"));
      if (this.failures.has(call)) throw this.failures.get(call);
      const reply = await this.invoke(messages);
      const raw = new AIMessage({
        content: reply.text,
        response_metadata: { model_name: SCRIPTED_USAGE.model },
        usage_metadata: {
          input_tokens: SCRIPTED_USAGE.inputTokens,
          output_tokens: SCRIPTED_USAGE.outputTokens,
          total_tokens: SCRIPTED_USAGE.inputTokens + SCRIPTED_USAGE.outputTokens,
        },
      });
      let parsed: unknown = null;
      try {
        const result = (schema as z.ZodType).safeParse(JSON.parse(raw.text));
        parsed = result.success ? result.data : null;
      } catch {
        // not JSON
      }
      return { raw, parsed };
    });
  }
}

/**
 * An error shaped like groq-sdk's BadRequestError when strict structured
 * output rejects the model's answer: HTTP 400, the body on `.error`, the
 * model's text in `failed_generation`. (Message copied from a real one.)
 */
export function groqSchemaRejection(
  failedGeneration: string,
  detail = "jsonschema: '/title' does not validate with /properties/title/maxLength: maxLength: got 316, want 300",
) {
  const message =
    "Generated JSON does not match the expected schema. Please adjust your prompt. " +
    `See 'failed_generation' for more details. Error: ${detail}`;
  return Object.assign(new Error(`400 ${message}`), {
    status: 400,
    error: {
      error: {
        message,
        type: "invalid_request_error",
        code: "json_validate_failed",
        failed_generation: failedGeneration,
      },
    },
  });
}

export {
  FAKE_RETRY_AFTER_SECONDS,
  type FakeLlmOptions,
  type FakeLlmServer,
  startFakeLlmServer,
} from "./fake-llm-server.js";
