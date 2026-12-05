# Working agreement for this repo

This is a **learning project**. The user is an experienced fullstack developer
(TypeScript, React/Next.js, REST, SQL) who is **new to queues, RAG, agents and
LLMOps**. The goal is understanding, not just working code. The user picks the
next step; work through it **one micro-step at a time**. The design decisions so
far are in [`ARCHITECTURE.md`](ARCHITECTURE.md).

## Response format for every step

Use these sections, in this order, with these headings. Concepts come first;
file changes come later. Explain like a senior engineer mentoring a peer: plain
language, concrete examples from THIS codebase, and no unexplained jargon.

### 1. The concept

- What problem this step solves, and what goes wrong without it (a concrete
  failure story, e.g. "a job fails at 3 a.m. and all you have is a log line").
- How it works, in plain words. Define every new term the first time it appears.
- A small diagram (ASCII or Mermaid) when there is a flow or a structure.

### 2. What we used, and why

For EVERY tool, library, service or pattern introduced in the step:

- **What it is**, in one or two sentences, for someone who has never used it.
- **Why we picked it**, and the realistic alternatives with why not.
- A table works well: `Choice | What it is | Why this | Alternatives`.
  Never introduce a tool (e.g. Langfuse, OpenTelemetry, Zod) without this.

### 3. How it fits into our system

Where it plugs into the existing flow (gateway → queue → worker → DB → UI):
which component calls what, and what changed in the request flow.

### 4. Files

Each file created or changed: what it does, and its key lines with the reason
for them. Link files as markdown links.

### 5. This project vs a client project

A real comparison, not one line. A table across the dimensions that apply:
cost, scale, security/privacy, reliability, operations/monitoring, compliance.
Columns: `Dimension | This project | Client project | Why the difference`.

### 6. What I verified

What I ran (installs, typecheck, lint, tests, build, live runs) and the results,
with the important output. State plainly anything NOT verified, and why.

### 7. Key takeaways

3–5 bullets: what to remember, including how it would come up in a design
review or an interview.

### 8. Done when

Exact **PowerShell** commands for the user to run, then the expected output.

- Use `curl.exe`, never `curl`.
- Send JSON on stdin so quoting works in both PowerShell 5.1 and 7:
  `'{"query":"..."}' | curl.exe -s --json '@-' http://localhost:4000/jobs`
- Prefer a verification script (`pnpm verify:*`) that exits non-zero on failure.
- Always print the POST response before using its id (`$r`), and make verify
  scripts REQUIRE an explicit job id. A failed POST (e.g. 429, 5 jobs/min per
  IP, shared with the web form) leaves `$r.jobId` empty, and a "newest job"
  fallback then silently checks an old job.
- Where there is a UI, prefer "submit in the browser, copy the id from the URL".

Then **STOP** and wait for confirmation before calling the step finished.

Answers to quick questions between steps don't need this format.

## Working rules

- Run installs, builds and verification yourself; the user runs the final check.
- Before handing over: Prettier, typecheck, lint, tests and build must pass.
- **Git is allowed.** The remote is the user's personal GitHub over the SSH
  alias `github-personal`, with name and email set in this repo only (the
  global config is a company account). Never point the remote at plain
  `github.com` or change the global git config. Never commit `.env*` files.
- **Never write `.env*` files** (a deny rule blocks it). Give the user the lines
  to add. Never print secrets: Node scripts can read `.env` with
  `process.loadEnvFile`, and print key NAMES only.
- **New npm dependencies:** pin to a release at least ~2 weeks old, and check
  peer dependencies (`pnpm peers check`).
- **Package pattern:** `tsconfig.build.json` with `rootDir: src`, the
  `@repo/config` ESLint config, `workspace:*` deps. `web-client` is the
  exception (Next builds it).
- **The user's dev processes may be running** (`pnpm dev:*`, tsc-watch reloads
  on change, `.env` is read only at startup). Check ports 3000 and 4000 with
  `netstat -ano` **every time** before starting your own, and stop whatever you start.
- **Clean up test jobs you create:** delete the `jobs` row (events cascade) and
  `queue.remove(id)` in Redis, or use a scratch queue and obliterate it. Never
  touch the user's jobs.
- **Conserve free-tier LLM quota:** one live call to verify, prefer Groq,
  no loops of live calls.

## Environment

- Windows 11, pnpm monorepo + Turbo (strict env mode). Config lives in the root
  `.env`; apps read it with `node --env-file-if-exists`.
- Postgres 17 + pgvector (port 5433, DB `research_engine`) and Redis 7 run in
  WSL, no Docker. `wsl redis-cli` works. `wsl psql` and PowerShell process
  listing are blocked: use Node scripts (`pg` via `createRequire` from
  `packages/db`) for SQL.
- Verification tools (root): `pnpm verify:structured|trace|tokens <jobId>`,
  `pnpm verify:errors` (scratch-queue harness with the fake LLM, no setup),
  `pnpm fake:llm` (fake Groq API on :4010, `[simulate:429|500|timeout|400]`
  markers; point the worker at it with `GROQ_BASE_URL`).
- LLM: Groq (`openai/gpt-oss-120b`) for chat, Gemini for embeddings, no Ollama.
  Langfuse Cloud, US region, for traces (read via the v2 observations API; the
  v3 `/api/public/traces` endpoints were removed on 2026-11-16).
