import { ReportSchema } from "@repo/shared-types";
import type { CitedPassage } from "@repo/shared-types";

// this is the access check for GET /jobs/:id/sources: only chunks the job's own report cites
export function citedChunkIds(result: unknown): number[] {
  const report = ReportSchema.safeParse(result);
  if (!report.success) return [];
  return report.data.citations.map((citation) => citation.chunkId);
}

// ids with no row are dropped (source deleted since)
export function inCitationOrder(ids: number[], rows: CitedPassage[]): CitedPassage[] {
  const byId = new Map(rows.map((row) => [row.chunkId, row]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}
