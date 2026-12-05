// write endpoints only: langfuse cloud removed GET /scores and /dataset-run-items,
// so the local results json is the source of truth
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

  ensureDataset(name: string, description: string): Promise<unknown> {
    return this.post("/datasets", { name, description });
  }

  // upserts by id, so re-running doesn't duplicate items
  upsertItem(item: {
    datasetName: string;
    id: string;
    input: unknown;
    expectedOutput: unknown;
    metadata?: Record<string, unknown>;
  }): Promise<unknown> {
    return this.post("/dataset-items", item);
  }

  linkRun(link: {
    runName: string;
    runDescription?: string;
    datasetItemId: string;
    traceId: string;
    metadata?: Record<string, unknown>;
  }): Promise<unknown> {
    return this.post("/dataset-run-items", link);
  }

  // id is trace + name, so posting again updates the score instead of adding a second one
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
