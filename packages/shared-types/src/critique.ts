import { z } from "zod";

/*
 * THE CRITIC (Phase 7.4): scores a report draft against a rubric.
 *
 *   cited     Does every point cite a chunk the notes cite?
 *             Checked in CODE (exact, free). The Analyst's schema already
 *             guarantees it, so it is a safety net and never costs a token.
 *   grounded  Is every claim backed by the notes it cites?      → LLM judge
 *   complete  Does it answer the request, and name what the notes leave open? → LLM judge
 *
 * Two layers again (as for the report):
 *  - CritiqueDraftSchema is what the CRITIC LLM writes: feedback, then verdicts.
 *  - CritiqueSchema is what we STORE: all three checks, and `pass`, computed
 *    in code. The model never decides `pass` on its own.
 */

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

/**
 * What the Critic LLM writes. `feedback` comes FIRST on purpose: JSON is
 * generated in order, so the model lists the problems before it gives its
 * verdicts, and the verdicts follow from them (reason, then conclude).
 */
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
  // Verdicts and feedback must agree, or the Analyst gets a "fail" it can't act
  // on (or a "pass" with complaints). An inconsistent answer goes through the
  // repair loop like any other schema error.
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

/** One review, as stored: every check, the feedback, and the verdict. */
export const CritiqueSchema = z.object({
  /** true only if every check passed (computed in code). */
  pass: z.boolean(),
  checks: z.object({ cited: z.boolean(), grounded: z.boolean(), complete: z.boolean() }),
  feedback: z.array(FeedbackItemSchema),
});
export type Critique = z.infer<typeof CritiqueSchema>;

/**
 * Attached to the stored report: how the Critic loop ended.
 *  - passed: the chosen draft passed every check.
 *  - unverified: the loop hit its cap (3 drafts) without a pass; the best
 *    draft is stored anyway, with the problems the Critic still saw.
 */
export const ReviewSchema = z.object({
  verdict: z.enum(["passed", "unverified"]),
  /** How many drafts the Analyst wrote (1 = accepted first time). */
  drafts: z.number().int().positive(),
  /** Which draft became the report (1-based). */
  chosenDraft: z.number().int().positive(),
  /** The Critic's feedback on the chosen draft. Empty when it passed. */
  openIssues: z.array(FeedbackItemSchema),
});
export type Review = z.infer<typeof ReviewSchema>;
