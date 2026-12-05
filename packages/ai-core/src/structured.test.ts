import { describe, expect, it } from "vitest";
import { z } from "zod";

import { StructuredOutputError, invokeStructured, providerSchemaRejection } from "./structured.js";
import {
  SCRIPTED_USAGE,
  ScriptedChatModel as ScriptedModel,
  groqSchemaRejection,
} from "./testing.js";

const Schema = z.object({
  title: z.string().min(3),
  tags: z.array(z.string()).min(2),
});
const prompt = { system: "You are a test.", user: "Describe a cat." };
const valid = JSON.stringify({ title: "Cats", tags: ["pets", "animals"] });
const oneTag = JSON.stringify({ title: "Cats", tags: ["pets"] });

describe("invokeStructured", () => {
  it("returns valid output from the first call", async () => {
    const model = new ScriptedModel({ responses: [valid] });
    const out = await invokeStructured(model, Schema, prompt, { name: "Thing" });
    expect(out).toEqual({ title: "Cats", tags: ["pets", "animals"] });
    expect(model.prompts).toHaveLength(1);
  });

  it("repairs once, telling the model what was wrong", async () => {
    const model = new ScriptedModel({ responses: [oneTag, valid] });
    const out = await invokeStructured(model, Schema, prompt, { name: "Thing" });

    expect(out.tags).toHaveLength(2);
    expect(model.prompts).toHaveLength(2);
    const repair = model.prompts[1]!;
    expect(repair).toContain("Describe a cat."); // original question is kept
    expect(repair).toContain('"pets"'); // shows its previous answer
    expect(repair).toMatch(/- tags: .*>=2/); // and the exact problem, with its path
  });

  it("gives up after one repair with a StructuredOutputError", async () => {
    const model = new ScriptedModel({ responses: [oneTag, oneTag] });
    const call = invokeStructured(model, Schema, prompt, { name: "Thing" });

    await expect(call).rejects.toBeInstanceOf(StructuredOutputError);
    await expect(call).rejects.toMatchObject({ schemaName: "Thing", attempts: 2 });
    await expect(call).rejects.toThrow(/tags:/);
    expect(model.prompts).toHaveLength(2); // never a third call
  });

  it("treats a non-JSON answer as invalid and repairs it", async () => {
    const model = new ScriptedModel({ responses: ["Sure! Cats are great.", valid] });
    await expect(invokeStructured(model, Schema, prompt, { name: "Thing" })).resolves.toEqual(
      JSON.parse(valid),
    );
    expect(model.prompts[1]).toContain("no JSON object");
    expect(model.prompts[1]).toContain("Sure! Cats are great."); // raw text shown back
  });

  it("accepts JSON wrapped in a ```json fence without a repair", async () => {
    const model = new ScriptedModel({ responses: ["```json\n" + valid + "\n```"] });
    await expect(invokeStructured(model, Schema, prompt, { name: "Thing" })).resolves.toEqual(
      JSON.parse(valid),
    );
    expect(model.prompts).toHaveLength(1);
  });

  it("maxRepairs: 0 fails on the first invalid answer", async () => {
    const model = new ScriptedModel({ responses: [oneTag, valid] });
    const call = invokeStructured(model, Schema, prompt, { name: "Thing", maxRepairs: 0 });
    await expect(call).rejects.toMatchObject({ attempts: 1 });
  });

  describe("onUsage (Phase 5.4)", () => {
    it("reports one call's tokens for a valid first answer", async () => {
      const usage: unknown[] = [];
      const model = new ScriptedModel({ responses: [valid] });
      await invokeStructured(model, Schema, prompt, {
        name: "Thing",
        onUsage: (u) => void usage.push(u),
      });
      expect(usage).toEqual([SCRIPTED_USAGE]);
    });

    it("counts the repair call too: two calls, two reports", async () => {
      const usage: unknown[] = [];
      const model = new ScriptedModel({ responses: [oneTag, valid] });
      await invokeStructured(model, Schema, prompt, {
        name: "Thing",
        onUsage: (u) => void usage.push(u),
      });
      expect(usage).toHaveLength(2);
    });

    it("reports usage even when the step ends in StructuredOutputError", async () => {
      const usage: unknown[] = [];
      const model = new ScriptedModel({ responses: [oneTag, oneTag] });
      const call = invokeStructured(model, Schema, prompt, {
        name: "Thing",
        onUsage: (u) => void usage.push(u),
      });
      await expect(call).rejects.toBeInstanceOf(StructuredOutputError);
      expect(usage).toHaveLength(2); // the tokens were spent, so they are counted
    });

    it("awaits onUsage before continuing, so a slow DB write isn't lost", async () => {
      const order: string[] = [];
      const model = new ScriptedModel({ responses: [valid] });
      await invokeStructured(model, Schema, prompt, {
        name: "Thing",
        onUsage: async () => {
          await new Promise((r) => setTimeout(r, 20));
          order.push("recorded");
        },
      });
      order.push("returned");
      expect(order).toEqual(["recorded", "returned"]);
    });
  });

  describe("provider-side schema rejection (Groq strict mode, 400 + failed_generation)", () => {
    const tooLong = JSON.stringify({ title: "x".repeat(316), tags: ["a"] });
    const Bounded = Schema.extend({ title: z.string().min(3).max(300) });

    it("is repaired like our own validation failure, not thrown as a 400", async () => {
      const model = new ScriptedModel({ responses: [valid] }); // the repair's answer
      model.failures.set(0, groqSchemaRejection(tooLong));
      const out = await invokeStructured(model, Bounded, prompt, { name: "Thing" });

      expect(out).toEqual(JSON.parse(valid));
      expect(model.prompts).toHaveLength(2);
      const repair = model.prompts[1]!;
      expect(repair).toContain("x".repeat(50)); // the rejected answer is shown back
      expect(repair).toMatch(/- title: .*<=300/); // with OUR exact problems
      expect(repair).toMatch(/- tags: .*>=2/);
    });

    it("counts no usage for the rejected call (the provider reports none)", async () => {
      const usage: unknown[] = [];
      const model = new ScriptedModel({ responses: [valid] });
      model.failures.set(0, groqSchemaRejection(tooLong));
      await invokeStructured(model, Bounded, prompt, {
        name: "Thing",
        onUsage: (u) => void usage.push(u),
      });
      expect(usage).toEqual([SCRIPTED_USAGE]); // only the repair call
    });

    it("accepts a rejected answer that OUR schema allows, with no extra call", async () => {
      const model = new ScriptedModel({ responses: [] });
      model.failures.set(0, groqSchemaRejection(valid));
      await expect(invokeStructured(model, Schema, prompt, { name: "Thing" })).resolves.toEqual(
        JSON.parse(valid),
      );
      expect(model.prompts).toHaveLength(1);
    });

    it("shows the provider's reason when the rejected text isn't even JSON", async () => {
      const model = new ScriptedModel({ responses: [valid] });
      model.failures.set(0, groqSchemaRejection('{"title": "Ca'));
      await invokeStructured(model, Schema, prompt, { name: "Thing" });
      expect(model.prompts[1]).toContain("no JSON object");
      expect(model.prompts[1]).toContain("provider: jsonschema: '/title'");
    });

    it("gives up after one repair with StructuredOutputError (invalid_output)", async () => {
      const model = new ScriptedModel({ responses: [] });
      model.failures.set(0, groqSchemaRejection(tooLong));
      model.failures.set(1, groqSchemaRejection(tooLong));
      const call = invokeStructured(model, Bounded, prompt, { name: "Thing" });
      await expect(call).rejects.toBeInstanceOf(StructuredOutputError);
      await expect(call).rejects.toMatchObject({ attempts: 2 });
    });

    it("leaves other 400s alone: a real bad request is still thrown", async () => {
      const badRequest = Object.assign(new Error("400 context too long"), {
        status: 400,
        error: { error: { message: "context too long", code: "context_length_exceeded" } },
      });
      expect(providerSchemaRejection(badRequest)).toBeUndefined();
      const model = new ScriptedModel({ responses: [valid] });
      model.failures.set(0, badRequest);
      await expect(invokeStructured(model, Schema, prompt, { name: "Thing" })).rejects.toBe(
        badRequest,
      );
      expect(model.prompts).toHaveLength(1);
    });
  });

  describe("timeoutMs (Phase 5.5)", () => {
    it("aborts a call that takes longer, with a TimeoutError", async () => {
      // FakeListChatModel's sleep option makes each reply take 500 ms.
      const model = new ScriptedModel({ responses: [valid], sleep: 500 });
      const call = invokeStructured(model, Schema, prompt, { name: "Thing", timeoutMs: 50 });
      await expect(call).rejects.toMatchObject({ name: "TimeoutError" });
    });

    it("lets a call that finishes in time through", async () => {
      const model = new ScriptedModel({ responses: [valid] });
      await expect(
        invokeStructured(model, Schema, prompt, { name: "Thing", timeoutMs: 5_000 }),
      ).resolves.toEqual(JSON.parse(valid));
    });
  });
});
