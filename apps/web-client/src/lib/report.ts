import type { Citation, Report } from "@repo/shared-types";

export const FINDING_LISTS = ["keyFindings", "opportunities", "risks"] as const;
export type FindingList = (typeof FINDING_LISTS)[number];

export interface NumberedSource {
  n: number;
  citation: Citation;
}

// numbered in order of first use, not the worker's order; uncited sources go last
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

export const findingAnchor = (list: FindingList, index: number) => `${list}-${index + 1}`;

export const sourceAnchor = (n: number) => `source-${n}`;

const LIST_LABELS: Record<FindingList, { one: string; all: string }> = {
  keyFindings: { one: "Key finding", all: "Key findings" },
  opportunities: { one: "Opportunity", all: "Opportunities" },
  risks: { one: "Risk", all: "Risks" },
};

// `where` comes from the LLM ("keyFindings[1].text"), so parse leniently and fall back to the raw text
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

// text fragment link (#:~:text=). Stops at brackets: Wikipedia's [8] superscripts break the match.
export function passageUrl(url: string, passage: string, maxWords = 8): string {
  const firstLine = passage.trim().split("\n")[0] ?? "";
  const words: string[] = [];
  for (const word of firstLine.split(/\s+/)) {
    if (!word || /[[\]]/.test(word) || words.length === maxWords) break;
    words.push(word);
  }
  if (words.length < 3) return url; // too short to match reliably
  // "-" is a text fragment delimiter and encodeURIComponent leaves it alone
  const text = encodeURIComponent(words.join(" ")).replace(/-/g, "%2D");
  return `${url}${url.includes("#") ? "" : "#"}:~:text=${text}`;
}
