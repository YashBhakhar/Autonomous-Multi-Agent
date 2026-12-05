// uses the v2 observations API; the v3 /api/public/traces endpoints were removed from Langfuse Cloud
import pg from "pg";

export interface Observation {
  id: string;
  traceId: string;
  projectId: string;
  type: string;
  name: string | null;
  parentObservationId: string | null;
  startTime: string;
  endTime: string | null;
  latency: number | null; // seconds
  level: string;
  model: string | null;
  input: string | null; // JSON string
  usageDetails: Record<string, number> | null;
}

export interface JobRow {
  id: string;
  status: string;
  created_at: Date;
  finished_at: Date | null;
  prompt_tokens: number;
  completion_tokens: number;
}

export const langfuseBaseUrl = (
  process.env.LANGFUSE_BASE_URL ?? "https://cloud.langfuse.com"
).replace(/\/$/, "");

function authHeader(): string {
  const { LANGFUSE_PUBLIC_KEY: pk, LANGFUSE_SECRET_KEY: sk } = process.env;
  if (!pk || !sk) {
    console.error("❌ LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY must be set in .env");
    process.exit(1);
  }
  return `Basic ${Buffer.from(`${pk}:${sk}`).toString("base64")}`;
}

// no "newest job" fallback on purpose: an empty $r.jobId after a failed POST would check an old job
export async function findJob(databaseUrl: string, id: string | undefined): Promise<JobRow> {
  if (!id) {
    console.error("❌ No job id given. Usage: pnpm verify:<name> <jobId>");
    console.error(
      "   If you passed $r.jobId, it was empty: the POST /jobs failed. Print $r to see why",
    );
    console.error(
      "   (429 = rate limit, 5 jobs/min; wait a minute). Or copy the id from the job page URL.",
    );
    process.exit(1);
  }
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const { rows } = await client.query<JobRow>(
    `SELECT id, status, created_at, finished_at, prompt_tokens, completion_tokens
     FROM jobs WHERE id = $1`,
    [id],
  );
  await client.end();
  const job = rows[0];
  if (!job) {
    console.error(`❌ No job ${id} in Postgres`);
    process.exit(1);
  }
  const ageMin = Math.round((Date.now() - job.created_at.getTime()) / 60_000);
  console.log(`Job ${job.id} (${job.status}, created ${ageMin} min ago)`);
  return job;
}

// must match jobTraceId() in @repo/ai-core
export const traceIdOf = (jobId: string) => jobId.replaceAll("-", "").toLowerCase();

export async function fetchObservations(job: JobRow): Promise<Observation[]> {
  // the API filters by start time, so bracket the job's lifetime
  const from = new Date(job.created_at.getTime() - 60_000);
  const to = new Date((job.finished_at?.getTime() ?? Date.now()) + 5 * 60_000);
  const all: Observation[] = [];
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({
      traceId: traceIdOf(job.id),
      fields: "core,basic,usage,io,model",
      fromStartTime: from.toISOString(),
      toStartTime: to.toISOString(),
      limit: "1000",
      ...(cursor ? { cursor } : {}),
    });
    const res = await fetch(`${langfuseBaseUrl}/api/public/v2/observations?${query}`, {
      headers: { Authorization: authHeader() },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401) {
      console.error(
        `❌ 401 from ${langfuseBaseUrl}: wrong keys, or keys from the other region (EU/US)?`,
      );
      process.exit(1);
    }
    if (!res.ok) {
      console.error(`❌ Langfuse API ${res.status}: ${(await res.text()).slice(0, 300)}`);
      process.exit(1);
    }
    const body = (await res.json()) as { data: Observation[]; meta?: { cursor?: string } };
    all.push(...body.data.filter((o) => !o.id.startsWith("t-"))); // "t-…" = empty-trace placeholder
    cursor = body.meta?.cursor;
  } while (cursor);
  return all;
}

// ingestion is async and can arrive in parts; polls for up to ~60s
export async function waitForObservations(
  job: JobRow,
  ready: (obs: Observation[]) => boolean,
): Promise<Observation[]> {
  let obs = await fetchObservations(job);
  for (let i = 0; i < 12 && !ready(obs); i++) {
    if (i === 0) process.stdout.write("Waiting for Langfuse ingestion");
    process.stdout.write(".");
    await new Promise((r) => setTimeout(r, 5_000));
    obs = await fetchObservations(job);
  }
  if (!ready(obs)) process.stdout.write("\n");
  return obs;
}

export const traceUrl = (obs: Observation[], jobId: string) =>
  obs[0] ? `${langfuseBaseUrl}/project/${obs[0].projectId}/traces/${traceIdOf(jobId)}` : "";
