import { z } from "zod";

/**
 * Output of the "summarise the query" step (Phase 5.2; the Researcher's first
 * job in Phase 7). The LLM is asked to return exactly this shape, and the
 * worker validates it with this same schema before storing it.
 *
 * `.describe()` texts are sent to the model as part of the JSON Schema, so
 * they are prompt text: write them for the model.
 */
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

/*
 * RESEARCHER AGENT (Phase 7.2)
 *
 * The Researcher reads source CHUNKS (from hybrid search) and writes
 * ResearchNotes: short facts, each pointing at the ONE chunk it came from.
 * The chunk id is the citation: the Analyst (7.3) builds the report from
 * these notes, and the Critic (7.4) checks claims against them.
 *
 * This schema checks the SHAPE (a positive integer id). Whether the id is one
 * of the chunks the model was actually shown depends on the run, so the
 * worker adds that check per call (see notesSchemaFor in the researcher).
 */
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

/**
 * A chunk the Researcher was shown: enough to cite it (title, section, URL)
 * without storing its text again. The text stays in `chunks`, by id.
 */
export const EvidenceSchema = z.object({
  chunkId: z.number().int().positive(),
  sourceId: z.uuid(),
  url: z.string().min(1),
  title: z.string().nullable(),
  headingPath: z.array(z.string()),
  tokenCount: z.number().int().nonnegative(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

/** Everything the Researcher node produces: its plan, what it read, its notes. */
export const ResearcherOutputSchema = z
  .object({
    plan: SummarySchema,
    /** The ingested source when the job had a URL, else null (whole corpus searched). */
    sourceId: z.uuid().nullable(),
    evidence: z.array(EvidenceSchema),
    notes: ResearchNotesSchema,
  })
  // Stored data is checked on the way back in: a fact citing a chunk that
  // isn't in `evidence` is invalid, whatever the model said at the time.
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

/**
 * The agents, in the order a job runs them (Phase 7). These are the `step`
 * names in progress events. Shared so the worker's graph and the web
 * timeline (9.2: it shows the steps still to come) can't drift apart.
 */
export const AGENT_STEPS = ["researcher", "analyst", "critic"] as const;
export type AgentStep = (typeof AGENT_STEPS)[number];

/**
 * The Critic loop's cap (Phase 7.4): at most 3 drafts (2 revisions) per job.
 * ALWAYS cap a self-correction loop: a critic that never says "pass" would
 * otherwise spend tokens until the provider (or the budget) stops it.
 */
export const MAX_DRAFTS = 3;
