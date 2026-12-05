import { chunks, sources } from "@repo/db";
import type { Database } from "@repo/db";
import { and, desc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { checkK, checkQuery, hitColumns, sourceFilter } from "./common.js";
import type { ChunkHit, SearchOptions } from "./common.js";

/*
 * Phase 6.5: keyword (full-text) search with Postgres, no API call.
 *
 * Each chunk has a `tsv` column (generated on insert): its words reduced to
 * normalised LEXEMES with the 'english' rules: lower-cased, stemmed
 * ("chunking" → "chunk"), stop words ("the", "is") dropped.
 *
 * websearch_to_tsquery('english', 'What is "Inverse Cloze Task" -retro')
 *   → 'invers' <-> 'cloze' <-> 'task' & !'retro'
 * It takes search-box syntax ("quoted phrase", OR, -exclude) and NEVER throws
 * on user input (to_tsquery does, on a stray "&" or ":"). The same 'english'
 * config as the tsv column is required, or the stems won't match.
 *
 * NOTE: plain words are ANDed. A long question only matches chunks holding
 * ALL its (non-stop) words, so for most full questions keyword search
 * returns nothing, and hybrid search falls back to the vector list. It
 * shines on short, exact queries: names, acronyms, error codes.
 *
 * `tsv @@ query` is served by the GIN index (chunks_tsv_idx); the ranking
 * (ts_rank_cd: how often and how close together the terms appear) is then
 * computed only for the rows that matched.
 */

export interface KeywordHit extends ChunkHit {
  /** ts_rank_cd: higher = better. Only comparable within one query. */
  textRank: number;
}

/**
 * "all": every word must appear (websearch_to_tsquery's AND). Precise, but
 *        a full question rarely matches anything.
 * "any": at least one word must appear (each & becomes |); ts_rank_cd then
 *        ranks chunks holding MORE of the words, closer together, first.
 *        Phrases ("a b" → a <-> b) are kept. An exclusion stays ANDed
 *        ("& !x"), but binds only to its neighbour: & groups tighter than |.
 */
export type KeywordMode = "all" | "any";

export interface KeywordSearchOptions extends SearchOptions {
  mode?: KeywordMode;
}

/** The tsquery for a search-box query. Exported for the retrieval eval. */
export function tsqueryFor(query: string, mode: KeywordMode = "all"): SQL {
  const all = sql`websearch_to_tsquery('english', ${query})`;
  if (mode === "all") return all;
  // (?!!) = "not followed by !", so "& !x" (an exclusion) stays an AND.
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
    .orderBy(desc(rank), chunks.id) // id: a stable order when ranks tie
    .limit(k);
  return rows.map((r) => ({ ...r, textRank: Number(r.textRank) }));
}
