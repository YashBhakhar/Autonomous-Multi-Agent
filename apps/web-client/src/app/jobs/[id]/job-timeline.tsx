"use client";

import type { JobEvent, JobStatus } from "@repo/shared-types";
import { MAX_DRAFTS, isTerminalEvent } from "@repo/shared-types";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { StatusBadge } from "@/components/status-badge";
import { formatDuration, formatNumber } from "@/lib/format";
import { describeStep, timelineRows } from "@/lib/pipeline";
import type { TimelineRow } from "@/lib/pipeline";
import type { CachedAnswer, Step, Timeline, Tokens } from "@/lib/timeline";
import { useNowSeconds } from "@/lib/use-clock";
import { useJobStream } from "./use-job-stream";
import type { Connection } from "./use-job-stream";

/**
 * Phase 9.2: the live agent timeline. A vertical rail, Researcher → Analyst
 * → Critic, with the steps still to come shown greyed out, each Critic
 * review's verdict and feedback, and a connection indicator that says
 * honestly whether updates are arriving.
 */
export function JobTimeline({ jobId, statusAtLoad }: { jobId: string; statusAtLoad: JobStatus }) {
  const router = useRouter();
  // The status when this component MOUNTED. Kept out of the prop on purpose:
  // router.refresh() re-renders the page with a newer status, and the
  // stream must not be torn down and reopened because of that.
  const [initialStatus] = useState(statusAtLoad);
  const refreshedOnStart = useRef(false);

  const onEvent = (event: JobEvent) => {
    // 9.1: refresh the server-rendered parts (facts card, report) when the
    // job starts, and when it ends. Not needed for a job already over at load.
    if (initialStatus === "queued" && event.type === "step_started" && !refreshedOnStart.current) {
      refreshedOnStart.current = true;
      router.refresh();
    }
    if (isTerminalEvent(event) && initialStatus !== "completed" && initialStatus !== "failed") {
      router.refresh();
    }
  };

  const { timeline, connection, reconnectNow } = useJobStream(jobId, initialStatus, onEvent);
  const status = displayStatus(timeline, statusAtLoad);
  const rows = timelineRows(timeline);
  const running = timeline.steps.find((step) => step.status === "running");

  return (
    <section className="space-y-4" aria-labelledby="timeline-heading">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="timeline-heading" className="text-sm font-semibold">
          Progress
        </h2>
        <StatusBadge status={status} />
        <ConnectionIndicator connection={connection} onRetry={reconnectNow} />
      </div>

      {/* Screen readers hear the current step when it changes. */}
      <p className="sr-only" aria-live="polite">
        {running ? `${describeStep(running.name, running.iteration).title} is working` : status}
      </p>

      {status === "queued" && timeline.steps.length === 0 && (
        <p className="text-sm text-zinc-500">Waiting in the queue for a worker…</p>
      )}

      {timeline.cached && <CacheHitNotice cached={timeline.cached} />}

      {rows.length > 0 && (
        <ol className="rounded-md border border-zinc-200 bg-white px-4 py-4 dark:border-zinc-800 dark:bg-zinc-900">
          {rows.map((row, i) => (
            <TimelineItem key={rowKey(row)} row={row} last={i === rows.length - 1} />
          ))}
        </ol>
      )}

      {rows.some((row) => row.kind === "pending" && row.name === "critic") && (
        <p className="text-xs text-zinc-500">
          If the Critic finds a problem, the report goes back to the Analyst for a revision, at most{" "}
          {MAX_DRAFTS} drafts in all.
        </p>
      )}

      <TokenSummary tokens={timeline.tokens} />

      {timeline.outcome?.type === "failed" && (
        <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          {timeline.outcome.error}
        </p>
      )}
    </section>
  );
}

/** The live events win over the status read when the page was rendered. */
function displayStatus(timeline: Timeline, statusAtLoad: JobStatus): JobStatus {
  if (timeline.outcome) return timeline.outcome.type;
  if (timeline.steps.length > 0) return "running";
  return statusAtLoad;
}

const rowKey = (row: TimelineRow) =>
  row.kind === "step" ? `${row.step.name}#${row.step.iteration}` : `${row.name}#${row.iteration}`;

function TimelineItem({ row, last }: { row: TimelineRow; last: boolean }) {
  const step = row.kind === "step" ? row.step : null;
  const { title, detail } = describeStep(
    step?.name ?? (row.kind === "pending" ? row.name : ""),
    step?.iteration ?? (row.kind === "pending" ? row.iteration : 1),
  );
  const state = step?.status ?? "pending";

  return (
    <li className="relative flex gap-3 pb-5 last:pb-0" data-step-state={state}>
      {/* The rail: a line from this dot down to the next one. */}
      {!last && (
        <span
          aria-hidden
          className="absolute top-7 bottom-1 left-3 w-px -translate-x-1/2 bg-zinc-200 dark:bg-zinc-700"
        />
      )}
      <Dot state={state} />
      <div className="min-w-0 flex-1 space-y-0.5 pt-0.5 text-sm">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className={state === "pending" ? "font-medium text-zinc-400" : "font-medium"}>
            {title}
          </span>
          {step && step.starts > 1 && (
            // A retry or a resume of the same pass (not a revision).
            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300">
              started {step.starts}×
            </span>
          )}
          <span className="ml-auto text-xs text-zinc-500 tabular-nums">
            {step ? <StepMeta step={step} /> : "waiting"}
          </span>
        </div>
        {detail && (
          <p className={`text-xs ${state === "pending" ? "text-zinc-400" : "text-zinc-500"}`}>
            {detail}
          </p>
        )}
        {step?.critique && <CritiqueDetail critique={step.critique} />}
      </div>
    </li>
  );
}

const dotStyles: Record<Step["status"] | "pending", string> = {
  done: "bg-green-600 text-white dark:bg-green-500",
  running: "border-2 border-blue-500 bg-white dark:bg-zinc-900",
  failed: "bg-red-600 text-white dark:bg-red-500",
  pending: "border-2 border-zinc-300 bg-white dark:border-zinc-600 dark:bg-zinc-900",
};

function Dot({ state }: { state: Step["status"] | "pending" }) {
  return (
    <span
      aria-hidden
      className={`relative z-10 flex size-6 shrink-0 items-center justify-center rounded-full text-xs ${dotStyles[state]}`}
    >
      {state === "done" && "✓"}
      {state === "failed" && "✗"}
      {state === "running" && <span className="size-2 animate-pulse rounded-full bg-blue-500" />}
    </span>
  );
}

/** Duration (live while running) and tokens for a step that has started. */
function StepMeta({ step }: { step: Step }) {
  const tokens = step.tokens
    ? ` · ${formatNumber(step.tokens.input + step.tokens.output)} tokens`
    : "";
  if (step.status === "running") {
    return (
      <>
        <Elapsed since={step.startedAt} />
        {tokens}
      </>
    );
  }
  if (step.status === "failed") return <>failed{tokens}</>;
  const time = step.durationMs !== undefined ? formatDuration(step.durationMs) : "done";
  return (
    <>
      {time}
      {tokens}
    </>
  );
}

/**
 * "running · 12 s", ticking. `since` is the worker's clock and `now` the
 * browser's: on one machine they agree; across machines, a skewed clock can
 * make this a little off (formatDuration shows a negative value as 0).
 */
function Elapsed({ since }: { since?: string }) {
  const nowSec = useNowSeconds();
  if (!since || nowSec === 0) return <>running…</>;
  // Whole seconds: it ticks once a second, so "12.0 s" would be false precision.
  const s = Math.max(0, Math.floor(nowSec - Date.parse(since) / 1000));
  return <>running · {s < 60 ? `${s} s` : formatDuration(s * 1000)}</>;
}

/**
 * Phase 7.5: the Critic's verdict on this draft, live (critic_feedback
 * events). A failed draft lists what the Analyst is asked to fix next.
 */
function CritiqueDetail({ critique }: { critique: NonNullable<Step["critique"]> }) {
  const checks = Object.entries(critique.checks)
    .map(([name, ok]) => `${name} ${ok ? "✓" : "✗"}`)
    .join(" · ");
  return (
    <div className="mt-1.5 space-y-1 text-xs" data-testid="critic-feedback">
      <p
        className={
          critique.pass
            ? "text-green-700 dark:text-green-400"
            : "text-amber-700 dark:text-amber-400"
        }
      >
        {critique.pass ? "Passed" : "Sent back to the Analyst"} · {checks}
      </p>
      {critique.feedback.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-4 text-zinc-600 dark:text-zinc-400">
          {critique.feedback.map((f, i) => (
            <li key={i}>
              <span className="font-medium">{f.where}</span>: {f.problem}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Phase 8: the job was answered from a cache, so no agent ran. Links to the
 * job that did the work (its timeline shows the real steps). A semantic hit
 * also shows WHICH question it matched, and how closely: the reader can judge
 * whether "similar" was similar enough.
 */
function CacheHitNotice({ cached }: { cached: CachedAnswer }) {
  const semantic = cached.kind === "semantic";
  return (
    <div
      className="space-y-1 rounded-md border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-200"
      data-testid="cache-hit"
    >
      <p>
        ⚡ Served from the {semantic ? "semantic" : "exact"} cache:{" "}
        {semantic ? "a very similar question" : "the same question"} was answered recently, so no
        agent ran and no tokens were spent
        {cached.tokensSaved ? ` (about ${formatNumber(cached.tokensSaved)} saved)` : ""}.{" "}
        <Link href={`/jobs/${cached.sourceJobId}`} className="underline underline-offset-2">
          See the original job
        </Link>
      </p>
      {semantic && cached.matchedQuery && (
        <p className="text-xs text-sky-800 dark:text-sky-300">
          Matched “{cached.matchedQuery}”
          {cached.similarity !== undefined &&
            ` · similarity ${(cached.similarity * 100).toFixed(1)}%`}
        </p>
      )}
    </div>
  );
}

/**
 * Total LLM tokens for the job (Phase 5.4), summed live from llm_usage events.
 * The same numbers are stored on the jobs row and match Langfuse's trace.
 */
function TokenSummary({ tokens }: { tokens: Tokens }) {
  const total = tokens.input + tokens.output;
  return (
    <dl className="flex gap-6 rounded-md border border-zinc-200 bg-white px-4 py-3 text-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div>
        <dt className="text-xs uppercase tracking-wide text-zinc-500">Total tokens</dt>
        <dd className="font-semibold tabular-nums" data-testid="total-tokens">
          {formatNumber(total)}
        </dd>
      </div>
      <div>
        <dt className="text-xs uppercase tracking-wide text-zinc-500">Input</dt>
        <dd className="tabular-nums">{formatNumber(tokens.input)}</dd>
      </div>
      <div>
        <dt className="text-xs uppercase tracking-wide text-zinc-500">Output</dt>
        <dd className="tabular-nums">{formatNumber(tokens.output)}</dd>
      </div>
    </dl>
  );
}

/**
 * Whether live updates are arriving. "Live" only after the stream really
 * opened; on a loss, when the next attempt is, with a button to try now.
 */
function ConnectionIndicator({
  connection,
  onRetry,
}: {
  connection: Connection;
  onRetry: () => void;
}) {
  switch (connection.state) {
    case "connecting":
      return <Indicator dot="bg-zinc-400" text="Connecting…" />;
    case "live":
      return <Indicator dot="bg-green-500 animate-pulse" text="Live" />;
    case "closed":
      return <Indicator dot="bg-zinc-400" text="Finished: no more updates" />;
    case "reconnecting":
      return (
        <span
          role="status"
          className="flex flex-wrap items-center gap-2 rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300"
        >
          <span aria-hidden className="size-2 animate-pulse rounded-full bg-amber-500" />
          {connection.offline ? "You're offline." : "Connection lost."}{" "}
          <RetryCountdown retryAt={connection.retryAt} attempt={connection.attempt} />
          <button
            type="button"
            onClick={onRetry}
            className="underline underline-offset-2 hover:text-amber-950 dark:hover:text-amber-100"
          >
            Retry now
          </button>
        </span>
      );
  }
}

function Indicator({ dot, text }: { dot: string; text: string }) {
  return (
    <span className="flex items-center gap-1.5 text-xs text-zinc-500">
      <span aria-hidden className={`size-2 rounded-full ${dot}`} />
      {text}
    </span>
  );
}

function RetryCountdown({ retryAt, attempt }: { retryAt: number; attempt: number }) {
  const nowSec = useNowSeconds();
  const seconds = nowSec === 0 ? null : Math.max(0, Math.ceil(retryAt / 1000 - nowSec));
  return (
    <span className="tabular-nums">
      {seconds ? `Reconnecting in ${seconds} s` : "Reconnecting…"} (attempt {attempt})
    </span>
  );
}
