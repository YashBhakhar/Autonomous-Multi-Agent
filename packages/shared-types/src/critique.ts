import { z } from "zod";

export const CRITERIA = ["cited", "grounded", "complete"] as const;
export const CriterionSchema = z.enum(CRITERIA);
export type Criterion = z.infer<typeof CriterionSchema>;

export const FeedbackItemSchema = z.object({
  criterion: CriterionSchema.describe("Which rubric check this problem fails."),
  where: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .describe('Which part of the draft, e.g. "summary", "keyFindings[1]", "risks".'),
  problem: z.string().trim().min(10).max(300).describe("What is wrong, specifically."),
  fix: z.string().trim().min(10).max(300).describe("What the Analyst should change."),
});
export type FeedbackItem = z.infer<typeof FeedbackItemSchema>;

// feedback comes first on purpose: the model lists problems before giving verdicts
export const CritiqueDraftSchema = z
  .object({
    feedback: z
      .array(FeedbackItemSchema.extend({ criterion: z.enum(["grounded", "complete"]) }))
      .max(6)
      .describe("Every real problem, most important first. Empty if there are none."),
    grounded: z
      .boolean()
      .describe("true if every claim in the draft is supported by the notes it cites."),
    complete: z
      .boolean()
      .describe(
        "true if the draft answers the request and names the important open questions (gaps).",
      ),
  })
  // verdicts and feedback must agree, otherwise the analyst gets a fail it can't act on
  .superRefine((c, ctx) => {
    for (const criterion of ["grounded", "complete"] as const) {
      const items = c.feedback.filter((f) => f.criterion === criterion).length;
      if (!c[criterion] && items === 0) {
        ctx.addIssue({
          code: "custom",
          path: [criterion],
          message: `${criterion} is false, but no feedback item says what to fix`,
        });
      }
      if (c[criterion] && items > 0) {
        ctx.addIssue({
          code: "custom",
          path: [criterion],
          message: `${criterion} is true, but ${items} feedback item(s) report a ${criterion} problem`,
        });
      }
    }
  });
export type CritiqueDraft = z.infer<typeof CritiqueDraftSchema>;

export const CritiqueSchema = z.object({
  // computed in code from the checks, never decided by the model
  pass: z.boolean(),
  checks: z.object({ cited: z.boolean(), grounded: z.boolean(), complete: z.boolean() }),
  feedback: z.array(FeedbackItemSchema),
});
export type Critique = z.infer<typeof CritiqueSchema>;

// unverified = hit the draft cap without a pass; the best draft is stored anyway
export const ReviewSchema = z.object({
  verdict: z.enum(["passed", "unverified"]),
  drafts: z.number().int().positive(),
  // 1-based
  chosenDraft: z.number().int().positive(),
  openIssues: z.array(FeedbackItemSchema),
});
export type Review = z.infer<typeof ReviewSchema>;
