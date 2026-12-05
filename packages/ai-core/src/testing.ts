import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import type { z } from "zod";

export const SCRIPTED_USAGE = { model: "scripted-model", inputTokens: 100, outputTokens: 20 };

// test double for invokeStructured callers; mimics withStructuredOutput(..., { includeRaw: true })
export class ScriptedChatModel extends FakeListChatModel {
  prompts: string[] = [];
  // 0-based call number -> error to throw instead of replying
  failures = new Map<number, unknown>();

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

// shaped like groq-sdk's BadRequestError for a strict-mode schema rejection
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
