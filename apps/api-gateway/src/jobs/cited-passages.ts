import { ReportSchema } from "@repo/shared-types";
import type { CitedPassage } from "@repo/shared-types";

/**
 * Phase 9.3: which chunks a job's stored report cites, in the report's
 * citation order. Empty when there is no report yet, or the result has an
 * older shape (before 7.3 a result was `{ summary }`, with no citations).
 *
 * This is also the AUTHORIZATION rule of `GET /jobs/:id/sources`: the endpoint
 * returns only chunks this job's report cites, never an arbitrary chunk id.
 * Asking for /jobs/A/sources can't read the corpus behind job B.
 */
export function citedChunkIds(result: unknown): number[] {
  const report = ReportSchema.safeParse(result);
  if (!report.success) return [];
  return report.data.citations.map((citation) => citation.chunkId);
}

/**
 * The rows SQL returned (in no particular order), sorted back into `ids`
 * order. An id with no row is left out: its source was deleted later.
 */
export function inCitationOrder(ids: number[], rows: CitedPassage[]): CitedPassage[] {
  const byId = new Map(rows.map((row) => [row.chunkId, row]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}
