// a retrieved chunk is a hit if it contains the answer phrase, so grading doesn't depend on chunk size.
// written before any eval run and kept fixed: don't tune these to the results.
export const EVAL_ARTICLE = "https://en.wikipedia.org/wiki/Retrieval-augmented_generation";

export interface EvalQuestion {
  id: string;
  question: string;
  // verbatim from the article; matching ignores whitespace and case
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

// the article answers none of these; used to test a distance cutoff
export const EVAL_CONTROLS = [
  "What is a good recipe for banana bread?",
  "Who won the 2018 FIFA World Cup?",
  "How do I change a flat tyre on a bicycle?",
];
