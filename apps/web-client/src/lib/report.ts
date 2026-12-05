import type { Citation, Report } from "@repo/shared-types";

/*
 * Phase 9.3: pure helpers for the report view (report-view.tsx), kept out of
 * the components so they're unit-tested.
 */

/** The three lists of points in a report, in the order the page shows them. */
export const FINDING_LISTS = ["keyFindings", "opportunities", "risks"] as const;
export type FindingList = (typeof FINDING_LISTS)[number];

export interface NumberedSource {
  /** What the reader sees: [1], [2]… */
  n: number;
  citation: Citation;
}

/**
 * Numbers the sources in order of FIRST USE, the way a paper does: the first
 * point's source is [1], a new source in the next point is [2], and a source
 * used again keeps its number. (`report.citations` is in the worker's order,
 * which would make the markers jump around: [3] [1] [4].)
 *
 * Citations that no point uses (none today, but the schema allows it) come last.
 */
export function numberSources(report: Report): {
  sources: NumberedSource[];
  numberOf: (chunkId: number) => number | undefined;
} {
  const byId = new Map(report.citations.map((c) => [c.chunkId, c]));
  const order: number[] = [];
  const seen = new Set<number>();
  const use = (id: number) => {
    if (!seen.has(id) && byId.has(id)) {
      seen.add(id);
      order.push(id);
    }
  };
  for (const list of FINDING_LISTS) {
    for (const finding of report[list]) finding.citations.forEach(use);
  }
  report.citations.forEach((c) => use(c.chunkId));

  const numbers = new Map(order.map((id, i) => [id, i + 1]));
  return {
    sources: order.map((id, i) => ({ n: i + 1, citation: byId.get(id)! })),
    numberOf: (chunkId) => numbers.get(chunkId),
  };
}

/** The HTML id of a point, so links can jump to it ("keyFindings-2"). */
export const findingAnchor = (list: FindingList, index: number) => `${list}-${index + 1}`;

/** The HTML id of a numbered source ("source-3"). */
export const sourceAnchor = (n: number) => `source-${n}`;

const LIST_LABELS: Record<FindingList, { one: string; all: string }> = {
  keyFindings: { one: "Key finding", all: "Key findings" },
  opportunities: { one: "Opportunity", all: "Opportunities" },
  risks: { one: "Risk", all: "Risks" },
};

/**
 * The Critic's `where` ("keyFindings[1]", "summary", "risks") in words, plus
 * the anchor to jump to. `where` is written by an LLM, so read it leniently
 * and fall back to the raw text: "keyFindings[1].text" still finds the point,
 * an index past the end of the list links to nothing.
 */
export function describeLocation(
  where: string,
  report: Report,
): { label: string; anchor?: string } {
  const match = /^\s*(summary|keyFindings|opportunities|risks)\s*(?:\[\s*(\d+)\s*\])?/i.exec(where);
  if (!match) return { label: where };
  const name = match[1]!.toLowerCase();
  if (name === "summary") return { label: "Summary", anchor: "summary" };

  const list = FINDING_LISTS.find((l) => l.toLowerCase() === name)!;
  if (match[2] === undefined) return { label: LIST_LABELS[list].all };
  const index = Number(match[2]);
  if (index >= report[list].length) return { label: where };
  return { label: `${LIST_LABELS[list].one} ${index + 1}`, anchor: findingAnchor(list, index) };
}

/**
 * A link that opens the page AND scrolls to the passage, highlighted: a
 * "text fragment" (`#:~:text=first%20words`), supported by Chrome, Edge,
 * Safari and Firefox. A browser without it, or a page that changed since we
 * read it, simply opens the page at the top: nothing breaks.
 *
 * We match the passage's first few words, stopping before anything in
 * brackets: Wikipedia's "[8]" and "[citation needed]" are rendered as
 * superscripts, which can break the match.
 */
export function passageUrl(url: string, passage: string, maxWords = 8): string {
  const firstLine = passage.trim().split("\n")[0] ?? "";
  const words: string[] = [];
  for (const word of firstLine.split(/\s+/)) {
    if (!word || /[[\]]/.test(word) || words.length === maxWords) break;
    words.push(word);
  }
  if (words.length < 3) return url; // too short to be a reliable match
  // `-`, `,` and `&` have a meaning inside a text fragment: escape them too.
  const text = encodeURIComponent(words.join(" ")).replace(/-/g, "%2D");
  // The directive comes after the page's own #fragment if it has one.
  return `${url}${url.includes("#") ? "" : "#"}:~:text=${text}`;
}
