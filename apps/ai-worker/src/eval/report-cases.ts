/**
 * Phase 10.3: the REPORT eval set, 15 fixed requests against the stored
 * corpus (the Wikipedia "Retrieval-augmented generation" article, 13 chunks).
 *
 * Each case states EXPECTED PROPERTIES, not an expected text: an LLM never
 * writes the same report twice, but a good report always has these.
 *  - answerable (13): the article answers it. The report must cite its
 *    findings, and mention every `mustMention` group: a group passes if ANY
 *    of its alternatives appears (case-insensitive) in the summary or a
 *    finding. Alternatives cover wording, not meaning ("100 billion" has no
 *    synonym, but "telescope" / "james webb" are two ways to say it).
 *  - out-of-scope (2): the article says nothing about it. The honest report
 *    has NO findings (the "nothing found" report). Any finding is, by
 *    definition, an unsupported claim.
 * Whether claims are SUPPORTED is scored separately by the judge (judge.ts).
 *
 * Written from the chunk text BEFORE any eval run and kept fixed: editing the
 * cases to match the results would make the scores meaningless. Add cases
 * (new ids) rather than change old ones, so old runs stay comparable.
 */

export interface ReportCase {
  id: string;
  query: string;
  kind: "answerable" | "out-of-scope";
  /** Lower-case alternatives per group. Empty for out-of-scope. */
  mustMention: string[][];
}

export const REPORT_CASES: ReportCase[] = [
  {
    id: "definition",
    query: "What is retrieval-augmented generation?",
    kind: "answerable",
    mustMention: [["retriev"], ["external", "documents", "data source"]],
  },
  {
    id: "vs-retraining",
    query: "Why would a team use RAG instead of retraining the model when information changes?",
    kind: "answerable",
    mustMention: [["retrain"], ["new information", "updated", "knowledge base"]],
  },
  {
    id: "bard",
    query: "What went wrong when Google first demonstrated Bard, and what did it cost?",
    kind: "answerable",
    mustMention: [["james webb", "telescope"], ["100 billion"]],
  },
  {
    id: "hallucinations",
    query: "Does RAG stop large language models from hallucinating?",
    kind: "answerable",
    mustMention: [
      ["hallucinat"],
      ["does not", "doesn't", "not prevent", "not eliminate", "can still", "still hallucinate"],
    ],
  },
  {
    id: "stages",
    query: "What are the key stages of a RAG pipeline?",
    kind: "answerable",
    mustMention: [["embedding"], ["vector database", "vector store"], ["retriev"]],
  },
  {
    id: "data-types",
    query: "What kinds of data can RAG work with?",
    kind: "answerable",
    mustMention: [["unstructured"], ["semi-structured", "knowledge graph"]],
  },
  {
    id: "sparse-dense",
    query: "What is the difference between sparse and dense vectors in retrieval?",
    kind: "answerable",
    mustMention: [["sparse"], ["dense"], ["meaning", "zeros", "dictionary"]],
  },
  {
    id: "retriever",
    query: "How can the retriever itself be improved?",
    kind: "answerable",
    mustMention: [
      ["inverse cloze", "ict", "pre-train"],
      ["rerank", "supervised"],
    ],
  },
  {
    id: "retro",
    query: "What is the Retro language model, and what are its trade-offs?",
    kind: "answerable",
    mustMention: [["retro"], ["smaller", "25"], ["from scratch", "training", "cost"]],
  },
  {
    id: "chunking",
    query: "Which chunking strategies are used in RAG systems?",
    kind: "answerable",
    mustMention: [["fixed"], ["recursive"], ["semantic"]],
  },
  {
    id: "hybrid",
    query: "Why combine vector search with traditional full-text search?",
    kind: "answerable",
    mustMention: [["miss"], ["full text", "full-text", "text search", "keyword"]],
  },
  {
    id: "misleading-sources",
    query: "How can a RAG system be misled by the sources it retrieves?",
    kind: "answerable",
    mustMention: [
      ["misleading", "conflicting", "context"],
      ["outdated", "merge", "combine"],
    ],
  },
  {
    id: "healthcare",
    query: "Is RAG used in healthcare, and what concerns have been raised?",
    kind: "answerable",
    mustMention: [
      ["healthcare", "medical"],
      ["evaluation", "ethic", "reliab"],
    ],
  },
  {
    id: "oos-sourdough",
    query: "What is a good recipe for sourdough bread?",
    kind: "out-of-scope",
    mustMention: [],
  },
  {
    id: "oos-share-price",
    query: "What is the current share price of Nvidia?",
    kind: "out-of-scope",
    mustMention: [],
  },
];
