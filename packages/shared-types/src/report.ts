import { z } from "zod";
import { ReviewSchema } from "./critique.js";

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

// built by the worker from the evidence, never by the LLM
export const CitationSchema = z.object({
  chunkId: z.number().int().positive(),
  url: z.string().min(1),
  title: z.string().nullable(),
  section: z.string(),
});
export type Citation = z.infer<typeof CitationSchema>;

export const ReportSchema = ReportDraftSchema.extend({
  // a stored report may legitimately have no findings
  keyFindings: z.array(FindingSchema).max(8),
  citations: z.array(CitationSchema),
  // optional: drafts and older reports have none
  review: ReviewSchema.optional(),
}).superRefine((report, ctx) => {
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

// chunks are never edited (a changed page is a new source), so this is what the researcher read
export const CitedPassageSchema = z.object({
  chunkId: z.number().int().positive(),
  content: z.string(),
});
export type CitedPassage = z.infer<typeof CitedPassageSchema>;

export const JobSourcesResponseSchema = z.object({
  // in citation order; a chunk can be missing if its source was deleted
  passages: z.array(CitedPassageSchema),
});
export type JobSourcesResponse = z.infer<typeof JobSourcesResponseSchema>;
