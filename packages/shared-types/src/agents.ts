import { z } from "zod";

// .describe() texts go to the model in the JSON Schema, so they are prompt text
export const SummarySchema = z.object({
  topic: z.string().trim().min(3).max(80).describe("A short title for the research topic."),
  summary: z
    .string()
    .trim()
    .min(20)
    .max(600)
    .describe("One to three sentences restating what the user wants to find out."),
  keyQuestions: z
    .array(z.string().trim().min(5).max(200))
    .min(3)
    .max(5)
    .describe("Three to five specific questions the research should answer."),
});
export type Summary = z.infer<typeof SummarySchema>;

// shape only; the worker checks per call that chunkId was one it actually showed
export const ResearchFactSchema = z.object({
  claim: z
    .string()
    .trim()
    .min(10)
    .max(400)
    .describe("One factual statement, in your own words, taken from a single chunk."),
  chunkId: z
    .number()
    .int()
    .positive()
    .describe('The id of the chunk this fact comes from, copied from its <chunk id="...">.'),
});
export type ResearchFact = z.infer<typeof ResearchFactSchema>;

export const ResearchNotesSchema = z.object({
  facts: z
    .array(ResearchFactSchema)
    .max(12)
    .describe("Up to 12 facts that help answer the request. Empty if the chunks contain none."),
  gaps: z
    .array(z.string().trim().min(5).max(200))
    .max(5)
    .describe("Key questions the chunks do NOT answer. Empty if every one is answered."),
});
export type ResearchNotes = z.infer<typeof ResearchNotesSchema>;

export const EvidenceSchema = z.object({
  chunkId: z.number().int().positive(),
  sourceId: z.uuid(),
  url: z.string().min(1),
  title: z.string().nullable(),
  headingPath: z.array(z.string()),
  tokenCount: z.number().int().nonnegative(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

export const ResearcherOutputSchema = z
  .object({
    plan: SummarySchema,
    // null when the job had no URL (whole corpus searched)
    sourceId: z.uuid().nullable(),
    evidence: z.array(EvidenceSchema),
    notes: ResearchNotesSchema,
  })
  // re-checked on read: a fact citing a chunk not in evidence is invalid
  .superRefine(({ evidence, notes }, ctx) => {
    const shown = new Set(evidence.map((e) => e.chunkId));
    notes.facts.forEach((fact, i) => {
      if (!shown.has(fact.chunkId)) {
        ctx.addIssue({
          code: "custom",
          path: ["notes", "facts", i, "chunkId"],
          message: `chunk ${fact.chunkId} is not in evidence`,
        });
      }
    });
  });
export type ResearcherOutput = z.infer<typeof ResearcherOutputSchema>;

export const AGENT_STEPS = ["researcher", "analyst", "critic"] as const;
export type AgentStep = (typeof AGENT_STEPS)[number];

// always cap a self-correction loop: 3 drafts = 2 revisions
export const MAX_DRAFTS = 3;
