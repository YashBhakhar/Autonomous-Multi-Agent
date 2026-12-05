import { describe, expect, it } from "vitest";
import {
  cacheSkipReason,
  hasDemoMarker,
  normaliseQuery,
  normaliseUrl,
  queryNames,
  queryNumbers,
  sameNames,
  sameNumbers,
  semanticGuard,
} from "./cache.js";
import type { Report } from "./report.js";

describe("normaliseQuery", () => {
  it("ignores case, extra whitespace and trailing punctuation", () => {
    expect(normaliseQuery("  What   is\tRAG?? ")).toBe("what is rag");
    expect(normaliseQuery("What is RAG.")).toBe("what is rag");
  });

  it("folds Unicode look-alikes (NFKC)", () => {
    // Full-width letters and the "ﬁ" ligature.
    expect(normaliseQuery("ＲＡＧ ﬁne-tuning")).toBe("rag fine-tuning");
  });

  it("keeps word order and inner punctuation: they can change the meaning", () => {
    expect(normaliseQuery("rag vs fine-tuning")).not.toBe(normaliseQuery("fine-tuning vs rag"));
    expect(normaliseQuery("Acme Q3 pricing")).not.toBe(normaliseQuery("Acme Q4 pricing"));
  });
});

describe("normaliseUrl", () => {
  it("lower-cases the host, drops the default port and the #fragment", () => {
    expect(normaliseUrl("HTTPS://Example.COM:443/Docs#intro")).toBe("https://example.com/Docs");
  });

  it("keeps the path's case and the query string", () => {
    expect(normaliseUrl("https://example.com/a?page=2")).not.toBe(
      normaliseUrl("https://example.com/A?page=2"),
    );
    expect(normaliseUrl("https://example.com/a?page=2")).not.toBe(
      normaliseUrl("https://example.com/a?page=3"),
    );
  });
});

describe("the number guard (8.2)", () => {
  it("extracts numbers as a sorted set", () => {
    expect(queryNumbers("Acme pricing Q3 2025, Q3 again")).toEqual(["2025", "3"]);
    expect(queryNumbers("version 1.5 of GPT-4")).toEqual(["1.5", "4"]);
    expect(queryNumbers("what is rag")).toEqual([]);
  });

  it("passes paraphrases that keep the same numbers (in any order)", () => {
    expect(sameNumbers("Acme pricing in Q3 2025", "What did Acme charge in 2025, Q3?")).toBe(true);
    expect(sameNumbers("what is rag", "explain retrieval augmented generation")).toBe(true);
  });

  it("rejects a changed date, quarter or amount (embeddings score these ~0.98)", () => {
    expect(sameNumbers("Acme pricing in Q3 2025", "Acme pricing in Q4 2025")).toBe(false);
    expect(sameNumbers("Acme pricing in Q3 2025", "Acme pricing in Q3 2024")).toBe(false);
    expect(sameNumbers("top 5 vector DBs", "top 10 vector DBs")).toBe(false);
    expect(sameNumbers("Acme pricing in 2025", "Acme pricing")).toBe(false);
  });

  it("is safe-side on words vs digits: a false miss, never a false hit", () => {
    expect(sameNumbers("Acme pricing Q3", "Acme pricing in the third quarter")).toBe(false);
  });
});

describe("the names guard (8.3)", () => {
  it("finds acronyms, brands and capitalised words after the first", () => {
    expect(queryNames("Explain RAG in the UK")).toEqual(["RAG", "UK"]);
    expect(queryNames("Compare PostgreSQL and MySQL")).toEqual(["PostgreSQL", "MySQL"]);
    expect(queryNames("Features of the iPhone Pro")).toEqual(["iPhone", "Pro"]);
    // The first word is usually just a capitalised sentence start...
    expect(queryNames("What is fine-tuning?")).toEqual([]);
    // ...unless it's an acronym or a brand.
    expect(queryNames("RAG vs fine-tuning")).toEqual(["RAG"]);
    expect(queryNames("PayPal fraud detection")).toEqual(["PayPal"]);
  });

  it("blocks another product of the same company (measured 0.926, above most paraphrases)", () => {
    expect(
      sameNames(
        "Google Docs vs Google Sheets for project tracking",
        "Google Docs vs Google Slides for project tracking",
      ),
    ).toBe(false);
    expect(sameNames("What is Claude Sonnet good at?", "What is Claude Haiku good at?")).toBe(
      false,
    );
    expect(sameNames("Inflation in the UK", "Inflation in the US")).toBe(false);
  });

  it("passes paraphrases: names match case-insensitively, in any position", () => {
    expect(
      sameNames("Explain Kubernetes to a beginner", "Kubernetes explained for beginners"),
    ).toBe(true);
    expect(sameNames("Compare PostgreSQL and MySQL", "compare mysql and postgresql")).toBe(true);
    expect(sameNames("What is RAG?", "RAG vs nothing: what is it?")).toBe(true);
  });

  it("is safe-side on acronym vs expansion: a false miss, never a false hit", () => {
    expect(sameNames("What is retrieval-augmented generation?", "Explain RAG simply")).toBe(false);
  });

  it("semanticGuard says which rule blocks, numbers first", () => {
    expect(semanticGuard("Acme Q3 2025", "Acme Q4 2025")).toBe("numbers");
    expect(semanticGuard("Pricing of Acme", "Pricing of Globex")).toBe("names");
    expect(semanticGuard("What is RAG?", "Can you explain what RAG is?")).toBeNull();
  });

  it("KNOWN LIMIT: a plain capitalised first word, or lower-case typing, is not seen as a name", () => {
    // Only the similarity threshold protects these (Notion/Obsidian measured 0.714).
    expect(semanticGuard("Acme pricing", "Globex pricing")).toBeNull();
    expect(semanticGuard("notion pricing", "obsidian pricing")).toBeNull();
  });
});

describe("hasDemoMarker", () => {
  it("finds [demo:…] markers, case-insensitively", () => {
    expect(hasDemoMarker("what is rag [demo:weak-draft]")).toBe(true);
    expect(hasDemoMarker("[DEMO:Weak-Draft] what is rag")).toBe(true);
    expect(hasDemoMarker("what is rag [demo]")).toBe(false);
  });
});

describe("cacheSkipReason", () => {
  const report = (overrides: Partial<Report> = {}): Report => ({
    summary: "x".repeat(40),
    keyFindings: [{ text: "RAG retrieves documents first.", citations: [1] }],
    opportunities: [],
    risks: [],
    citations: [{ chunkId: 1, url: "https://example.com", title: null, section: "" }],
    review: { verdict: "passed", drafts: 1, chosenDraft: 1, openIssues: [] },
    ...overrides,
  });

  it("caches a passed report with findings", () => {
    expect(cacheSkipReason(report(), "what is rag")).toBeNull();
  });

  it.each([
    ["a demo run", report(), "what is rag [demo:weak-draft]", /demo/],
    [
      "an unverified report",
      report({ review: { verdict: "unverified", drafts: 3, chosenDraft: 2, openIssues: [] } }),
      "q",
      /did not pass/,
    ],
    ["a report without a review", report({ review: undefined }), "q", /did not pass/],
    ["a 'nothing found' report", report({ keyFindings: [] }), "q", /no findings/],
  ])("does not cache %s", (_name, r, query, reason) => {
    expect(cacheSkipReason(r, query)).toMatch(reason);
  });
});
