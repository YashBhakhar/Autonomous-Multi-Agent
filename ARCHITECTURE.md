# Architecture and decision record

**What this is:** the design decisions behind this research pipeline, why each was made, and
what would change if the same system were built for a client. Each decision also says
**when** to change it, so the record stays useful after the first version.

**Who it's for:** a tech lead or reviewer deciding whether to take this design to a client,
and whoever maintains it next. The step-by-step build history is in
[`ai_event_driven_microservices_blueprint.md`](ai_event_driven_microservices_blueprint.md);
its Section 3 is the short version of this document.

**Status (2026-12):** a single-user local system. Free LLM tiers, native Postgres and Redis in
WSL, no deployment, no authentication. Everything below marked _measured_ was run on it.

---

## 1. The system at a glance

```text
browser ──POST /jobs──▶ api-gateway ──add job──▶ Redis (BullMQ queue, exact cache, pub/sub)
   ▲                    (NestJS)                        │
   └──── SSE ───────────  validate, rate-limit,         ▼
         (replay from      cache lookup, stream     ai-worker (LangGraph)
          job_events,                                Researcher → Analyst ⇄ Critic
          then live)                                     │
                         Postgres + pgvector ◀───────────┘   LLM: Groq · embeddings: Gemini
                         jobs, job_events, sources,          traces: Langfuse Cloud
                         chunks, query_cache, langgraph.*
```

| Component     | Responsibility                                                                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web-client`  | Next.js. Submit form, job list, live timeline, report view.                                                                                           |
| `api-gateway` | NestJS. Validation (shared Zod schemas), per-IP rate limit, exact + semantic cache lookup, enqueue, SSE, Bull Board.                                  |
| `ai-worker`   | BullMQ consumer. Ingestion (fetch, SSRF guard, chunk, embed), hybrid retrieval, the agent graph, cache writes, maintenance sweeps.                    |
| `packages/*`  | `shared-types` (every contract between apps), `db` (Drizzle schema + migrations), `ai-core` (provider factory, structured output, tracing), `config`. |

A request: the gateway validates and rate-limits it, checks both caches, inserts a `jobs` row
and a BullMQ job with **the same id**, and returns `202`. The worker runs the graph, writing a
`job_events` row and publishing to Redis after every step. The browser's SSE stream replays the
stored events first, then follows the live ones.

---

## 2. Decisions

Each decision lists: the choice here, the choice for a client, and the signal that should
trigger the change.

### D1. Slow work goes through a queue

- **Here:** the gateway only accepts and stores. A separate worker process does the 30–120 s of
  LLM work. A crash, deploy or traffic burst never loses an accepted request.
- **Client:** same. Scale workers independently of gateways, on **queue depth and the age of the
  oldest waiting job**, not CPU (workers mostly wait on the LLM).
- **Evidence:** _measured_ (load test, 100 jobs in one burst): `POST /jobs` p50 19 ms, while the
  median job waited 15 s in the queue before work started. Without the queue, that wait would be
  an HTTP timeout.

### D2. BullMQ on Redis, at-least-once, with an idempotent worker

- **Here:** BullMQ (retries, backoff, concurrency, limiter, Bull Board). The BullMQ job id is the
  `jobs` row id, so a duplicate enqueue is ignored. Every job may run more than once (a stalled
  lock, a crash), so the processor is idempotent, and LangGraph saves the graph state to Postgres
  after every node, so a re-run resumes from the last finished step.
- **Client:** BullMQ on **managed Redis** (ElastiCache, Redis Cloud) with persistence on. Move to
  **durable execution (Temporal, Inngest)** if runs need human approval steps, take hours, or
  must survive deploys mid-step without hand-written checkpoint and resume code.
- **Change when:** you start writing your own workflow state machine around the queue.

### D3. One retry layer, and it respects the provider

- **Here:** SDK-level retries are off. BullMQ is the only retry layer: 3 attempts, exponential
  backoff, but **never sooner than the provider's `Retry-After`**. Errors are classified:
  permanent errors (400, invalid key) fail at once; a 429 **pauses the whole queue** and doesn't
  spend an attempt (the quota belongs to the account, not to the job). Structured output that
  fails the Zod schema gets one repair round trip inside the same call.
- **Client:** same, plus a **circuit breaker and a fallback provider** for outages. The provider
  factory (`ai-core/providers.ts`) already makes switching a config change.
- **Evidence:** _measured_: 3 provider 429s in a 100-job run each froze all ~95 waiting jobs for
  7.5 s. Throughput fell from 3.0 to 1.8 jobs/s, with no failed jobs.

### D4. Three rate limits, each protecting something different

| Limit                  | Protects                               | Here                                    | Client                                                                                            |
| ---------------------- | -------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------- |
| API (`POST /jobs`)     | the system from one caller             | 5 per minute **per IP**, Redis-backed   | per **user / tenant / API key**, from the identity, not the IP; an edge rate limit (WAF) in front |
| Worker limiter         | the provider quota, across all workers | N job **starts** per window, queue-wide | a **token budget** per tenant and per model (see below)                                           |
| Provider `Retry-After` | the provider's quota for the account   | pauses the queue                        | same                                                                                              |

- **The gap to close for a client:** the worker limiter counts job starts, but providers limit
  **tokens**. A real job averages ~18.6K tokens (_measured_), so on Groq's free tier (8K tokens a
  minute) 100 jobs would take about 4 hours, whatever the limiter says. A client system needs
  per-tenant token budgets (a reservation before each call, reconciled with the actual usage),
  and a paid tier sized from load-test numbers.

### D5. Live progress: SSE + Redis pub/sub + replay from Postgres

- **Here:** every step is written to `job_events` **and** published. A browser that connects
  late, or reconnects, gets the stored events first (SSE `id` = row id), then the live stream.
  No step is ever missed.
- **Client:** same pattern up to thousands of concurrent streams. Configure load balancer idle
  timeouts and heartbeats for long-lived connections. Move to a managed real-time service (Ably,
  Pusher, AppSync) for very large fan-out or multiple regions.

### D6. One Postgres for relational data and vectors

- **Here:** Postgres 17 + pgvector (HNSW). Drizzle with plain-SQL migrations. Retrieval is
  **hybrid**: vector search plus keyword search (any-word mode), merged with Reciprocal Rank
  Fusion (k = 60). Keywords help with rare exact terms (an acronym moved from #2 to #1). On 10
  labelled questions both approaches found all 10 in the top 5 (the corpus is one article, too
  small to separate them), and hybrid ranked slightly better (MRR 0.87 vs 0.85). **Re-measure on
  a real corpus** before relying on the gain. Every vector stores its embedding model, so a model
  change means re-embedding, not mixing incompatible vectors.
- **Client:** managed Postgres (RDS/Aurora, Azure Flexible Server, Neon) with backups,
  point-in-time recovery, and migrations run by CI/CD, never by hand. **Row-level security by
  tenant.** A dedicated vector database only above roughly 10M vectors, or for filtering pgvector
  can't do fast.

### D7. Two result caches

- **Here:** an **exact** cache in Redis (sha256 of the normalised query and URL, ~5 ms) and a
  **semantic** cache in pgvector (embed the query, similarity ≥ **0.90**). Only reports the Critic
  passed are cached, 24 h TTL. The embedding call in the request path has a 3 s timeout; on
  timeout the lookup counts as a miss and the job just runs.
- **Evidence:** _measured_: 0.90 was chosen on 46 labelled query pairs. At 0.90, 13 of 20
  paraphrases hit with 0 false hits; the original 0.92 caught only 9.
- **Client:** cache keys **scoped per tenant** (today one user's cached report can answer
  another user's similar question, which is fine for one user and a data leak for two),
  invalidation when a source changes, and the threshold re-measured on the client's own queries.

### D8. LLM providers behind one factory; structured output everywhere

- **Here:** `getChatModel` / `createEmbedder` select the provider from config: Groq
  (`openai/gpt-oss-120b`) for reasoning, Gemini (`gemini-embedding-001`, 768 dims) for
  embeddings. (The original plan's local Ollama embeddings were dropped; Gemini is used
  instead.) Every LLM output is parsed against a Zod schema. Citations are built in code from
  chunk ids, never trusted as written by the model.
- **Client:** paid APIs with **enterprise data terms** (no training on client data, regional
  processing, retention controls). Choose the model **by running the eval set** (D11), not by
  public benchmarks. Use a cheap model for cheap steps. Track cost per job and tenant (tokens are
  already recorded per job and step).

### D9. Agents as an explicit graph with a hard stop

- **Here:** LangGraph. The Researcher runs once (plan, ingest, search, notes). Then Analyst and
  Critic loop, at most **3 drafts**, with a recursion limit as a backstop. If no draft passes,
  the best one is stored, marked "unverified".
- **Client:** keep the explicit graph for multi-step flows (plain SDK calls for linear ones).
  Tune the Critic with the eval set. Early eval results (11 of 15 cases, preliminary) show it
  failing reports for not covering questions the source can't answer. That costs two extra drafts
  per case, while an independent judge found most of those reports fully supported. Consider a
  human review step where a wrong report is costly.

### D10. Everything from outside is untrusted

- **Here:**
  - **SSRF:** every URL is resolved and checked against the IANA special-purpose ranges before
    connecting, at every redirect. Anything that isn't a valid public IP is blocked (fail
    closed). Property tests found and closed two IPv6 wrappings of IPv4 addresses.
  - **Prompt injection:** the query, page text **and anything an LLM wrote from them** are escaped
    and tagged as data. A scraped page can't fake our prompt structure, including through an
    agent's notes passed to the next agent.
  - Structured outputs and code-built citations limit what a hijacked model could do.
- **Client:** add network egress control (a proxy or network policy that enforces the same rules
  outside the app), robots.txt and terms-of-service compliance with legal sign-off, a scraping
  service (Firecrawl, Playwright workers) for JavaScript-heavy sites, and a red-team pass on the
  prompts.

### D11. Testing in five layers

- **Here:**

  | Layer       | What it catches                                       | How                                                                                                          |
  | ----------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
  | Unit        | logic errors                                          | Vitest; property-based tests (fast-check) for the chunker, RRF, SSRF policy, cache keys                      |
  | Integration | broken wiring between gateway, queue, worker, DB, SSE | real gateway process + worker, fake LLM, separate test DB and Redis index                                    |
  | Contract    | the web client and the API disagreeing                | the gateway's output parsed with the schema the client uses                                                  |
  | Eval        | worse answers after a prompt or model change          | 15 fixed cases scored on citations, coverage, abstaining, and groundedness (an LLM judge outside the system) |
  | Load        | wrong capacity assumptions                            | autocannon, 100 jobs, queue-depth timeline, limiter and concurrency checks                                   |

- **Client:** all of it in **CI as gates**: tests on every push, the eval set on every prompt or
  model change (block on a drop in groundedness), a nightly smoke test against the real LLM, load
  tests against staging before releases.

### D12. Operations: observability, config, runtime

| Concern        | Here                                                           | Client                                                                                                                                             |
| -------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| LLM traces     | Langfuse Cloud (prompts, tokens, latency per step)             | **self-hosted** Langfuse or a provider with a DPA, because prompts contain client data                                                             |
| Service health | Bull Board (Basic auth, required in production), console logs  | OpenTelemetry → Grafana / Datadog: queue depth, time in queue, failure rate, tokens per tenant; structured logs with `jobId` and `traceId`; alerts |
| Config         | `.env`, validated by Zod at startup (fails fast)               | the same validation, with values from a **secret manager**                                                                                         |
| Retention      | hourly sweep of expired cache rows and stale graph checkpoints | an agreed retention policy for jobs, events, reports and ingested pages (GDPR deletion requests included)                                          |
| Runtime        | native WSL services, `pnpm dev`, no Docker                     | containers (ECS, Cloud Run, Kubernetes), Terraform, separate staging and production                                                                |

### D13. No authentication, no tenants

- **Here:** single user, deliberately. The learning goals were elsewhere.
- **Client:** a managed identity provider (Auth0, Clerk, Cognito, Entra ID), JWT verified in a
  NestJS guard, and a **`tenant_id` on every row, cache key, queue job and trace**. This is the
  largest change, and it touches most of the other decisions: see the risks below.

---

## 3. What to change first for a client

In order. The first three are blockers: don't put client data in before they're done.

1. **Identity and tenant isolation** (D13). Including the two places where data is shared
   across users today:
   - **retrieval:** a job without a URL searches the **whole** `chunks` corpus, so one tenant's
     ingested pages could feed another tenant's report;
   - **the semantic and exact caches** (D7).
2. **Data terms and data location:** enterprise LLM agreements, self-hosted or DPA-covered
   tracing, a secret manager, managed and backed-up Postgres and Redis.
3. **Token budgets per tenant** (D4), so one customer can't exhaust the provider quota for all.
4. **Observability and alerts** (D12): time in queue and failure rate first. Users feel those.
5. **CI gates**, including the eval gate (D11).
6. **Durable execution**, only if the workflow grows human steps or hour-long runs (D2).

## 4. What should not change

These held up under testing and are worth keeping in any version:

- **Contracts in one shared package** (`shared-types`): gateway, worker and browser parse the
  same Zod schemas, so a contract change fails the build, not production.
- **Job id = queue id, idempotent processing, checkpoints:** duplicates and crashes are normal
  events, not incidents.
- **One retry layer that obeys `Retry-After`.**
- **Replay-then-subscribe** for live progress.
- **Thresholds chosen from measurements** (cache similarity, limiter settings), with the
  measurement kept so it can be re-run.
- **A fixed eval set**, run before trusting any prompt or model change.

## 5. Known limitations today

| Limitation                                        | Impact here                         | Impact for a client                       |
| ------------------------------------------------- | ----------------------------------- | ----------------------------------------- |
| No tenancy: shared retrieval corpus and caches    | none (one user)                     | data leak between customers               |
| Worker limiter counts starts, not tokens          | free-tier daily caps stop eval runs | one customer can exhaust the quota        |
| Critic loops on "completeness" (preliminary eval) | ~2 extra drafts on some reports     | higher cost and latency per report        |
| Gateways hold SSE connections                     | none                                | connection limits at scale                |
| Single worker process tested; no soak test        | none                                | unknown long-run behaviour (memory, pool) |
| Groq free tier: 8K tokens/min, 200K tokens/day    | slow evals, ~4 h for 100 real jobs  | n/a (paid tier)                           |

## 6. Measured numbers

| What                          | Result                                                                     | Where it came from        |
| ----------------------------- | -------------------------------------------------------------------------- | ------------------------- |
| Semantic cache threshold      | 0.90: 13/20 paraphrases hit, 0 false hits (46 labelled pairs)              | `pnpm eval:cache` (8.3)   |
| Exact / semantic cache hit    | ~5 ms / ~100–300 ms (the embedding call dominates)                         | 8.1–8.2                   |
| Tokens per real job           | ~18.6K (Researcher ~4.8K, ~6.4K per Analyst+Critic draft)                  | Langfuse, 10.3            |
| Gateway under a 100-job burst | `POST /jobs` p50 19 ms, p99 ~170 ms                                        | `pnpm load:test` (10.4)   |
| Throughput, fake 1 s LLM      | limiter-bound 3.07 jobs/s; concurrency-bound 3.99 (Little's law: 4.00)     | `pnpm load:test` (10.4)   |
| Report quality, prompt v1     | grounded 0.95, coverage 1.00, citations 1.00 (11 of 15 cases, preliminary) | `pnpm eval:report` (10.3) |
