/**
 * Phase 6.6: the retrieval eval set for the Wikipedia RAG article.
 *
 * Each question has an ANSWER PHRASE: a short verbatim piece of the article
 * that answers it. A retrieved chunk is a hit if it contains the phrase.
 * That makes the expectation independent of chunk size (chunk #7 at 200
 * tokens is not chunk #7 at 800), so every setting is graded the same way.
 *
 * Written from the article text BEFORE any eval run, and kept fixed: tuning
 * the questions to the results would make the numbers meaningless.
 * Mix: 7 paraphrased (meaning) + 3 exact-term (names, acronyms, versions).
 */

export const EVAL_ARTICLE = "https://en.wikipedia.org/wiki/Retrieval-augmented_generation";

export interface EvalQuestion {
  id: string;
  question: string;
  /** Verbatim from the article (whitespace and case are ignored when matching). */
  answer: string;
  kind: "paraphrase" | "exact-term";
}

export const EVAL_QUESTIONS: EvalQuestion[] = [
  {
    id: "stock",
    question: "How much market value did Google lose after its chatbot's demo mistake?",
    answer: "$100 billion decline",
    kind: "paraphrase",
  },
  {
    id: "stuffing",
    question: "What is it called when extra relevant context is added to the user's input?",
    answer: "prompt stuffing",
    kind: "paraphrase",
  },
  {
    id: "obama",
    question: "Why did an AI answer claim a former US president was Muslim?",
    answer: "rhetorical chapter title",
    kind: "paraphrase",
  },
  {
    id: "ict",
    question: "Which pre-training task teaches a retriever by predicting masked text?",
    answer: "Inverse Cloze Task (ICT)",
    kind: "paraphrase",
  },
  {
    id: "smaller",
    question: "How much smaller can a language model designed around retrieval be?",
    answer: "25-time smaller network",
    kind: "paraphrase",
  },
  {
    id: "retro++",
    question: "Retro++",
    answer: "is called Retro++",
    kind: "exact-term",
  },
  {
    id: "chunk-size",
    question: "Are bigger text pieces always better for retrieval?",
    answer: "trade-off between focused retrieval and contextual completeness",
    kind: "paraphrase",
  },
  {
    id: "splade",
    question: "SPLADE query expansion",
    answer: "such as SPLADE, with query expansion",
    kind: "exact-term",
  },
  {
    id: "retrain",
    question: "Can retrieval remove the need to retrain models completely?",
    answer: "it does not remove it entirely",
    kind: "paraphrase",
  },
  {
    id: "kl",
    question: "KL divergence",
    answer: "minimizing KL divergence",
    kind: "exact-term",
  },
];

/** Off-topic questions: the article answers none of them. Used to test a distance cutoff. */
export const EVAL_CONTROLS = [
  "What is a good recipe for banana bread?",
  "Who won the 2018 FIFA World Cup?",
  "How do I change a flat tyre on a bicycle?",
];
