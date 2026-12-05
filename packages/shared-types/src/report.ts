import { z } from "zod";
import { ReviewSchema } from "./critique.js";

/*
 * THE REPORT (Phase 7.3): what a research job produces, stored in jobs.result.
 *
 * Two layers, so the model can't invent a source:
 *  - ReportDraftSchema is what the ANALYST LLM writes: text plus chunk ids.
 *  - ReportSchema is what we STORE: the draft plus `citations`, which the
 *    worker builds in CODE from the Researcher's evidence (URL, title,
 *    section). The model only picks ids; it never writes a URL.
 *
 * `.describe()` texts are sent to the model as part of the JSON Schema.
 */

export const FindingSchema = z.object({
  text: z.string().trim().min(10).max(500).describe("One point, in plain language."),
  citations: z
    .array(z.number().int().positive())
    .min(1)
    .max(3)
    .describe('Ids of the chunks that back this point, from the notes\' chunk="..." attributes.'),
});
export type Finding = z.infer<typeof FindingSchema>;

export const ReportDraftSchema = z.object({
  summary: z
    .string()
    .trim()
    .min(40)
    .max(1200)
    .describe("Three to five sentences that answer the request for a non-expert reader."),
  keyFindings: z
    .array(FindingSchema)
    .min(1)
    .max(8)
    .describe("The most important facts that answer the request."),
  opportunities: z
    .array(FindingSchema)
    .max(5)
    .describe("What the reader could gain or do, if the notes support it. Empty otherwise."),
  risks: z
    .array(FindingSchema)
    .max(5)
    .describe("Limits, risks or downsides, if the notes support them. Empty otherwise."),
});
export type ReportDraft = z.infer<typeof ReportDraftSchema>;

/** A source a finding cites. Built by the worker from the evidence, never by the LLM. */
export const CitationSchema = z.object({
  chunkId: z.number().int().positive(),
  url: z.string().min(1),
  title: z.string().nullable(),
  /** Heading path inside the page, e.g. "Challenges > RAG poisoning". */
  section: z.string(),
});
export type Citation = z.infer<typeof CitationSchema>;

export const ReportSchema = ReportDraftSchema.extend({
  // A stored report may have no findings: "the sources had nothing on this"
  // is an honest answer (the worker writes it without calling the LLM).
  keyFindings: z.array(FindingSchema).max(8),
  citations: z.array(CitationSchema),
  // Phase 7.4: how the Critic loop ended (passed, or unverified after the cap).
  // Optional: the Analyst's drafts have none, and neither do 7.3 reports.
  review: ReviewSchema.optional(),
}).superRefine((report, ctx) => {
  // Every id a finding cites must resolve to a citation the reader can open.
  const known = new Set(report.citations.map((c) => c.chunkId));
  for (const list of ["keyFindings", "opportunities", "risks"] as const) {
    report[list].forEach((finding, i) => {
      finding.citations.forEach((id, j) => {
        if (!known.has(id)) {
          ctx.addIssue({
            code: "custom",
            path: [list, i, "citations", j],
            message: `chunk ${id} has no entry in citations`,
          });
        }
      });
    });
  }
});
export type Report = z.infer<typeof ReportSchema>;

/**
 * Phase 9.3: the text of one passage a report cites (`GET /jobs/:id/sources`),
 * shown when the reader expands a citation. The report stores only WHERE a
 * claim comes from (chunk id, URL, section); the words themselves stay in the
 * `chunks` table. Chunks are never edited (a changed page is a new source
 * with new chunks), so this is exactly what the Researcher read.
 */
export const CitedPassageSchema = z.object({
  chunkId: z.number().int().positive(),
  content: z.string(),
});
export type CitedPassage = z.infer<typeof CitedPassageSchema>;

export const JobSourcesResponseSchema = z.object({
  /**
   * One entry per cited chunk that still exists, in the report's citation
   * order. A chunk can be missing: its source was deleted after the job ran.
   */
  passages: z.array(CitedPassageSchema),
});
export type JobSourcesResponse = z.infer<typeof JobSourcesResponseSchema>;
