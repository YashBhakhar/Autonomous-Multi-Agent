/**
 * Phase 9.1: the job list API (`GET /jobs`) returns exactly what Postgres has.
 *
 *   pnpm verify:job-list
 *
 * Read-only: it creates no jobs and calls no LLM. Needs the gateway running
 * (API_URL, default http://localhost:4000). Exits 1 if anything is wrong.
 * Run it while no job is queued or running: a status that changes during the
 * walk would (correctly) make the API and the SQL snapshot disagree.
 *
 * Checks:
 *  - walking every page (small pages, so there are many) returns each job
 *    exactly once, in the same order as SQL: no duplicates, no gaps;
 *  - each status filter, and a text search, match the same WHERE in SQL;
 *  - `q=%` is a literal "%", not a LIKE wildcard;
 *  - bad input is a 400: an unknown status, a garbage cursor, a cursor with a
 *    millisecond timestamp;
 *  - WHY the cursor keeps microseconds: on 3 rows created in one millisecond
 *    (a temp table, rolled back), a millisecond cursor loses rows.
 */
import { coreEnvSchema, loadEnv } from "@repo/config/env";
import { JobStatusSchema } from "@repo/shared-types";
import pg from "pg";

const API = process.env.API_URL ?? "http://localhost:4000";
const env = loadEnv(coreEnvSchema);
const client = new pg.Client({ connectionString: env.DATABASE_URL });
await client.connect();

let failures = 0;
const check = (ok: boolean, label: string, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
};

interface Page {
  jobs: { id: string; status: string }[];
  nextCursor: string | null;
}

/** Follows nextCursor until the last page. */
async function walk(params: Record<string, string>, pageSize: number) {
  const ids: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const qs = new URLSearchParams({ ...params, limit: String(pageSize) });
    if (cursor) qs.set("cursor", cursor);
    const res = await fetch(`${API}/jobs?${qs}`);
    if (!res.ok) throw new Error(`GET /jobs?${qs} → ${res.status} ${await res.text()}`);
    const page = (await res.json()) as Page;
    ids.push(...page.jobs.map((j) => j.id));
    cursor = page.nextCursor;
    pages++;
  } while (cursor && pages < 1000);
  return { ids, pages };
}

/** The same list, straight from SQL. */
async function sqlIds(where: string, args: unknown[] = []) {
  const { rows } = await client.query<{ id: string }>(
    `select id from jobs where ${where} order by created_at desc, id desc`,
    args,
  );
  return rows.map((r) => r.id);
}

async function compare(
  label: string,
  params: Record<string, string>,
  size: number,
  where: string,
  args: unknown[] = [],
) {
  const { ids, pages } = await walk(params, size);
  const expected = await sqlIds(where, args);
  const duplicates = ids.length - new Set(ids).size;
  const same = ids.length === expected.length && ids.every((id, i) => id === expected[i]);
  check(
    same && duplicates === 0,
    label,
    `${ids.length} jobs in ${pages} pages, ${duplicates} duplicates; SQL has ${expected.length}`,
  );
}

const status = async (path: string) => (await fetch(`${API}${path}`)).status;

try {
  console.log(`API: ${API}\n`);

  // 1. Paging: no duplicates, no gaps, same order as SQL.
  await compare("all jobs, pages of 3", {}, 3, "true");
  await compare("all jobs, pages of 7", {}, 7, "true");

  // 2. Filters.
  for (const s of JobStatusSchema.options) {
    await compare(`status=${s}`, { status: s }, 4, "status = $1", [s]);
  }
  const { rows } = await client.query<{ query: string }>(
    "select query from jobs order by created_at desc limit 1",
  );
  const word = rows[0]?.query.match(/[A-Za-z]{4,}/)?.[0];
  if (word) {
    // Upper-cased on purpose: the search is case-insensitive.
    await compare(`q=${word.toUpperCase()}`, { q: word.toUpperCase() }, 3, "query ilike $1", [
      `%${word}%`,
    ]);
  }
  await compare("q=% is a literal percent sign", { q: "%" }, 5, "position('%' in query) > 0");

  // 3. Bad input → 400, never a 500.
  const ms = Buffer.from(
    JSON.stringify(["2026-11-24T10:15:03.123Z", crypto.randomUUID()]),
  ).toString("base64url");
  for (const [label, path] of [
    ["unknown status", "/jobs?status=paused"],
    ["garbage cursor", "/jobs?cursor=garbage"],
    ["millisecond cursor", `/jobs?cursor=${ms}`],
  ]) {
    const code = await status(path!);
    check(code === 400, `${label} → 400`, `got ${code}`);
  }

  // 4. Why microseconds: 3 rows in ONE millisecond, pages of 1.
  await client.query("begin");
  await client.query("create temp table t (created_at timestamptz, id int) on commit drop");
  await client.query(
    `insert into t values ('2026-11-24 07:30:38.773252Z', 3), ('2026-11-24 07:30:38.773200Z', 2), ('2026-11-24 07:30:38.773100Z', 1)`,
  );
  const seen: Record<string, number[]> = { ms: [], us: [] };
  for (const mode of ["ms", "us"] as const) {
    let cursor: [string, number] | null = null;
    for (;;) {
      const args: unknown[] = cursor ?? [null, null];
      const res = await client.query<{ id: number; created_at: Date; us: string }>(
        `select id, created_at, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as us
           from t
          where $1::timestamptz is null or (created_at, id) < ($1::timestamptz, $2::int)
          order by created_at desc, id desc limit 1`,
        args,
      );
      const row = res.rows[0];
      if (!row) break;
      seen[mode]!.push(row.id);
      cursor = [mode === "ms" ? row.created_at.toISOString() : row.us, row.id];
    }
  }
  await client.query("rollback");
  console.log(`\n  3 rows in one millisecond, pages of 1:`);
  console.log(`    millisecond cursor (a JS Date) saw ids [${seen.ms}]`);
  console.log(`    microsecond cursor (our format) saw ids [${seen.us}]`);
  check(seen.us!.join() === "3,2,1", "the microsecond cursor sees all 3 rows");
} finally {
  await client.end();
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
