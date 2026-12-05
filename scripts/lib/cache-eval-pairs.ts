/**
 * Phase 8.3: labelled question pairs for tuning the semantic cache.
 *
 * `same: true` means ONE report answers both: a hit is correct.
 * `same: false` means they deserve different reports: a hit would serve the
 * WRONG answer. The label is the one thing a person must decide; everything
 * else (similarity, the number guard, the sweep) is computed.
 *
 * Grow this list from real traffic: `pnpm cache:report` lists near-misses
 * (just below the threshold) and the closest misses; label them and add them here.
 */
export interface LabelledPair {
  a: string;
  b: string;
  same: boolean;
  category:
    | "paraphrase"
    | "reorder"
    | "typo"
    | "entity"
    | "product"
    | "flip"
    | "scope"
    | "topic"
    | "number";
}

export const CACHE_EVAL_PAIRS: LabelledPair[] = [
  // --- SAME question (a hit is right) ------------------------------------
  {
    category: "paraphrase",
    same: true,
    a: "What is retrieval-augmented generation?",
    b: "Can you tell me what retrieval augmented generation means?",
  },
  {
    category: "paraphrase",
    same: true,
    a: "What is retrieval-augmented generation?",
    b: "Explain RAG (retrieval-augmented generation) in simple terms",
  },
  {
    category: "paraphrase",
    same: true,
    a: "What is retrieval-augmented generation?",
    b: "what's retrieval augmented generation",
  },
  {
    category: "paraphrase",
    same: true,
    a: "How to reduce LLM hallucinations",
    b: "Ways to make an LLM hallucinate less",
  },
  {
    category: "paraphrase",
    same: true,
    a: "Benefits of RAG for customer support chatbots",
    b: "Advantages of using RAG in customer service bots",
  },
  {
    category: "paraphrase",
    same: true,
    a: "Acme Corp pricing in Q3 2025",
    b: "What did Acme Corp charge in Q3 2025?",
  },
  {
    category: "paraphrase",
    same: true,
    a: "What are the main risks of using AI in healthcare?",
    b: "What risks does AI pose in healthcare?",
  },
  {
    category: "paraphrase",
    same: true,
    a: "How does a vector database work?",
    b: "Explain how vector databases work",
  },
  {
    category: "paraphrase",
    same: true,
    a: "What is the difference between RAG and fine-tuning?",
    b: "RAG vs fine-tuning: what's the difference?",
  },
  {
    category: "paraphrase",
    same: true,
    a: "Best practices for prompt engineering",
    b: "What are good prompt engineering practices?",
  },
  {
    category: "paraphrase",
    same: true,
    a: "How do transformers handle long context?",
    b: "How do transformer models deal with long context windows?",
  },
  {
    category: "paraphrase",
    same: true,
    a: "What causes inflation?",
    b: "Why does inflation happen?",
  },
  {
    category: "paraphrase",
    same: true,
    a: "Summarise the history of the Apollo program",
    b: "Give me a summary of the Apollo program's history",
  },
  {
    category: "paraphrase",
    same: true,
    a: "What are the health benefits of intermittent fasting?",
    b: "Health benefits of intermittent fasting",
  },
  {
    category: "paraphrase",
    same: true,
    a: "How does HNSW indexing work?",
    b: "Explain the HNSW index algorithm",
  },
  {
    category: "paraphrase",
    same: true,
    a: "Pros and cons of microservices",
    b: "What are the advantages and disadvantages of microservices?",
  },
  {
    category: "paraphrase",
    same: true,
    a: "How to secure a REST API",
    b: "What are the best ways to secure a REST API?",
  },
  {
    category: "paraphrase",
    same: true,
    a: "Explain Kubernetes to a beginner",
    b: "Kubernetes explained for beginners",
  },
  {
    category: "reorder",
    same: true,
    a: "Compare PostgreSQL and MySQL for analytics",
    b: "Compare MySQL and PostgreSQL for analytics",
  },
  {
    category: "typo",
    same: true,
    a: "What is retrieval-augmented generation?",
    b: "What is retreival augmented generation?",
  },

  // --- DIFFERENT question (a hit serves the wrong report) ------------------
  // Another company / thing, no numbers: only the threshold protects these.
  {
    category: "entity",
    same: false,
    a: "Acme Corp pricing in Q3 2025",
    b: "Globex pricing in Q3 2025",
  },
  {
    category: "entity",
    same: false,
    a: "Compare PostgreSQL and MySQL for analytics",
    b: "Compare PostgreSQL and MongoDB for analytics",
  },
  {
    category: "entity",
    same: false,
    a: "What is the pricing of Notion?",
    b: "What is the pricing of Obsidian?",
  },
  {
    category: "entity",
    same: false,
    a: "How does Stripe handle fraud detection?",
    b: "How does PayPal handle fraud detection?",
  },
  { category: "entity", same: false, a: "Pros and cons of React", b: "Pros and cons of Vue" },
  {
    category: "entity",
    same: false,
    a: "History of the Roman Empire",
    b: "History of the Ottoman Empire",
  },
  {
    category: "entity",
    same: false,
    a: "Side effects of ibuprofen",
    b: "Side effects of paracetamol",
  },
  {
    category: "entity",
    same: false,
    a: "Inflation in the UK in 2022",
    b: "Inflation in the US in 2022",
  },
  // Two products of ONE company (the 8.2 carry-over): names barely differ.
  {
    category: "product",
    same: false,
    a: "What is Claude Sonnet good at?",
    b: "What is Claude Haiku good at?",
  },
  {
    category: "product",
    same: false,
    a: "Features of the iPhone Pro",
    b: "Features of the iPhone Air",
  },
  { category: "product", same: false, a: "AWS Lambda pricing", b: "AWS Fargate pricing" },
  {
    category: "product",
    same: false,
    a: "Google Docs vs Google Sheets for project tracking",
    b: "Google Docs vs Google Slides for project tracking",
  },
  // The opposite aspect or action.
  {
    category: "flip",
    same: false,
    a: "Benefits of RAG for customer support chatbots",
    b: "Risks of RAG for customer support chatbots",
  },
  {
    category: "flip",
    same: false,
    a: "Advantages of remote work",
    b: "Disadvantages of remote work",
  },
  {
    category: "flip",
    same: false,
    a: "Why did the Apollo program succeed?",
    b: "Why did the Apollo program end?",
  },
  {
    category: "flip",
    same: false,
    a: "How to install PostgreSQL on Ubuntu",
    b: "How to uninstall PostgreSQL on Ubuntu",
  },
  // Narrower or wider scope: a general report doesn't answer the specific question.
  {
    category: "scope",
    same: false,
    a: "What is retrieval-augmented generation?",
    b: "How is retrieval-augmented generation used in healthcare?",
  },
  { category: "scope", same: false, a: "Risks of AI", b: "Risks of AI in healthcare" },
  {
    category: "scope",
    same: false,
    a: "How does a vector database work?",
    b: "How do I choose a vector database?",
  },
  {
    category: "scope",
    same: false,
    a: "EU AI Act requirements for startups",
    b: "EU AI Act requirements for large companies",
  },
  // Another topic in the same area.
  {
    category: "topic",
    same: false,
    a: "How to reduce LLM hallucinations",
    b: "How to reduce LLM latency",
  },
  {
    category: "topic",
    same: false,
    a: "What is retrieval-augmented generation?",
    b: "What is fine-tuning?",
  },
  // Numbers: the number guard's job.
  {
    category: "number",
    same: false,
    a: "Acme Corp pricing in Q3 2025",
    b: "Acme Corp pricing in Q4 2025",
  },
  {
    category: "number",
    same: false,
    a: "Acme Corp pricing in Q3 2025",
    b: "Acme Corp pricing in Q3 2024",
  },
  { category: "number", same: false, a: "Top 5 vector databases", b: "Top 10 vector databases" },
  {
    category: "number",
    same: false,
    a: "New features in Python 3.12",
    b: "New features in Python 3.13",
  },
];
