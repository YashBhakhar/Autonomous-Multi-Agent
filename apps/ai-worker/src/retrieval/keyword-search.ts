import { chunks, sources } from "@repo/db";
import type { Database } from "@repo/db";
import { and, desc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { checkK, checkQuery, hitColumns, sourceFilter } from "./common.js";
import type { ChunkHit, SearchOptions } from "./common.js";

export interface KeywordHit extends ChunkHit {
  textRank: number;
}

// "all" ANDs every word, so a full question rarely matches; "any" ORs them and lets ts_rank_cd sort
export type KeywordMode = "all" | "any";

export interface KeywordSearchOptions extends SearchOptions {
  mode?: KeywordMode;
}

// websearch_to_tsquery never throws on user input (to_tsquery does); 'english' must match the tsv column
export function tsqueryFor(query: string, mode: KeywordMode = "all"): SQL {
  const all = sql`websearch_to_tsquery('english', ${query})`;
  if (mode === "all") return all;
  // (?!!) skips "& !x" so exclusions stay ANDed
  return sql`regexp_replace(${all}::text, ' & (?!!)', ' | ', 'g')::tsquery`;
}

export async function searchByKeyword(
  db: Database,
  query: string,
  options: KeywordSearchOptions = {},
): Promise<KeywordHit[]> {
  checkQuery(query);
  const k = checkK(options.k);
  if (options.sourceIds?.length === 0) return [];
  const tsquery = tsqueryFor(query, options.mode);
  const rank = sql<number>`ts_rank_cd(${chunks.tsv}, ${tsquery})`;

  const rows = await db
    .select({ ...hitColumns, textRank: rank })
    .from(chunks)
    .innerJoin(sources, eq(sources.id, chunks.sourceId))
    .where(and(sql`${chunks.tsv} @@ ${tsquery}`, sourceFilter(options.sourceIds)))
    .orderBy(desc(rank), chunks.id) // id keeps ties in a stable order
    .limit(k);
  return rows.map((r) => ({ ...r, textRank: Number(r.textRank) }));
}
