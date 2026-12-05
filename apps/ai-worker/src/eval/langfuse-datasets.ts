/**
 * Phase 10.3: the few Langfuse public-API calls an eval run needs, with
 * plain fetch (Basic auth: public key = user, secret key = password).
 *
 *   dataset        a named set of test inputs ("research-report-eval")
 *   dataset item   one input + its expected properties (one ReportCase)
 *   run item       links an item to the TRACE that ran it, under a run name
 *                  ("analyst-v1-…"). Langfuse v4 calls a run an experiment.
 *   score          a named number on a trace (grounded = 0.8)
 * In the Langfuse UI: Datasets → research-report-eval → runs, side by side.
 *
 * Only WRITE endpoints are used. Probed 2026-12-01: these POSTs still exist,
 * while Langfuse Cloud removed the old GET /scores and GET /dataset-run-items
 * on 2026-11-16 (now GET /v3/scores and /experiment-items, and reads may lag
 * minutes). So the local results JSON is the source of truth for comparing.
 */
export interface LangfuseKeys {
  baseUrl: string;
  publicKey: string;
  secretKey: string;
}

export class LangfuseDatasets {
  private readonly auth: string;

  constructor(private readonly keys: LangfuseKeys) {
    this.auth = `Basic ${Buffer.from(`${keys.publicKey}:${keys.secretKey}`).toString("base64")}`;
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    const res = await fetch(`${this.keys.baseUrl}/api/public${path}`, {
      method: "POST",
      headers: { authorization: this.auth, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Langfuse POST ${path} → ${res.status}: ${text.slice(0, 300)}`);
    return text ? (JSON.parse(text) as unknown) : null;
  }

  /** Creates the dataset, or updates its description if it exists (an upsert by name). */
  ensureDataset(name: string, description: string): Promise<unknown> {
    return this.post("/datasets", { name, description });
  }

  /** Upserts by `id`: re-running doesn't duplicate items, and an edit replaces them. */
  upsertItem(item: {
    datasetName: string;
    id: string;
    input: unknown;
    expectedOutput: unknown;
    metadata?: Record<string, unknown>;
  }): Promise<unknown> {
    return this.post("/dataset-items", item);
  }

  /** Records that `traceId` ran `datasetItemId` in run `runName`. */
  linkRun(link: {
    runName: string;
    runDescription?: string;
    datasetItemId: string;
    traceId: string;
    metadata?: Record<string, unknown>;
  }): Promise<unknown> {
    return this.post("/dataset-run-items", link);
  }

  /**
   * Upserts by id (trace + name): posting again UPDATES the score instead of
   * adding a second one, so re-graded runs (rescoreRun) can be re-synced.
   */
  score(score: {
    traceId: string;
    name: string;
    value: number;
    comment?: string;
  }): Promise<unknown> {
    return this.post("/scores", {
      id: `${score.traceId}-${score.name}`,
      ...score,
      dataType: "NUMERIC",
    });
  }
}
