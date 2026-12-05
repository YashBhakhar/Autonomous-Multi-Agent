# Autonomous Multi-Agent

A research assistant built as event-driven microservices. You submit a question (and optionally a
URL). A queue hands the job to a worker, where a small team of LLM agents (Researcher, Analyst,
Critic) gathers evidence, writes a cited report and checks it. The browser follows progress live.

It started as a learning project for queues, RAG, agents and LLMOps. It runs locally on free LLM
tiers, with no authentication or deployment. The design decisions, and what would change for a
client system, are in [ARCHITECTURE.md](ARCHITECTURE.md).

## How it works

```text
browser ──POST /jobs──▶ api-gateway ──add job──▶ Redis (BullMQ queue, exact cache, pub/sub)
   ▲                    (NestJS)                        │
   └──── SSE ───────────                                ▼
                                                   ai-worker (LangGraph)
                                                   Researcher → Analyst ⇄ Critic
                         Postgres + pgvector ◀───────────┘
```

| Part                    | What it does                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| `apps/web-client`       | Next.js UI: submit form, job list, live timeline, report view, stats page.                                    |
| `apps/api-gateway`      | NestJS API: validation, per-IP rate limit, exact and semantic cache, enqueue, SSE stream, Bull Board.         |
| `apps/ai-worker`        | BullMQ consumer: fetch and chunk pages (with an SSRF guard), hybrid retrieval, the agent graph, cache writes. |
| `packages/shared-types` | Zod schemas for every contract between the apps.                                                              |
| `packages/db`           | Drizzle schema and SQL migrations (Postgres 17 + pgvector).                                                   |
| `packages/ai-core`      | LLM and embedding provider factory, structured output, Langfuse tracing, a fake LLM server for tests.         |
| `packages/config`       | Shared env validation, ESLint and Prettier config.                                                            |

## Tech

TypeScript, pnpm workspaces + Turborepo, NestJS, Next.js, BullMQ on Redis, LangGraph, Drizzle on
Postgres with pgvector, Zod, Vitest. LLM: Groq (`openai/gpt-oss-120b`). Embeddings: Gemini.
Traces: Langfuse Cloud.

## Getting started

You need Node 22 or newer, pnpm, Postgres 17 with the pgvector extension, and Redis 7.

```powershell
pnpm install
```

1. Copy `.env.example` to `.env` and fill it in. The keys you must provide yourself are
   `GROQ_API_KEY`, `GOOGLE_API_KEY` and, for traces, `LANGFUSE_PUBLIC_KEY` and
   `LANGFUSE_SECRET_KEY`. `DATABASE_URL` and `REDIS_URL` point at your local services. `.env` is
   git-ignored.
2. Create the database, then apply the migrations:

   ```powershell
   pnpm db:migrate
   ```

3. Check that everything is reachable:

   ```powershell
   pnpm check:services
   ```

4. Start the three apps, each in its own terminal:

   ```powershell
   pnpm dev:gateway   # http://localhost:4000
   pnpm dev:worker
   pnpm dev:web       # http://localhost:3000
   ```

Open http://localhost:3000, submit a question, and watch the timeline fill in.

## Everyday commands

| Command                                              | What it does                                                      |
| ---------------------------------------------------- | ----------------------------------------------------------------- |
| `pnpm typecheck` · `pnpm lint` · `pnpm format:check` | Static checks across the monorepo.                                |
| `pnpm test`                                          | Unit tests (no Postgres, Redis or network needed).                |
| `pnpm test:integration`                              | Real gateway and worker with a fake LLM, on a separate test DB.   |
| `pnpm build`                                         | Build every package and app.                                      |
| `pnpm fake:llm`                                      | Fake Groq API on port 4010, for runs that cost no quota.          |
| `pnpm verify:*` (for example `pnpm verify:errors`)   | End-to-end checks that exit non-zero on failure.                  |
| `pnpm eval:report` · `pnpm eval:retrieval`           | Quality evals. These call real LLMs, so mind the free-tier quota. |
| `pnpm load:test`                                     | Sends 100 jobs at the gateway and reports queue behaviour.        |

## Notes

- Never commit `.env`. Only `.env.example` is tracked.
- Several `verify:*` scripts need a job id, which you can copy from the job page URL in the
  browser.
- There is no authentication or tenant isolation, so don't put data you care about into it.
  [ARCHITECTURE.md](ARCHITECTURE.md) lists what a multi-user version would need.
