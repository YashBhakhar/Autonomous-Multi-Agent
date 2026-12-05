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

export function JobTimeline({ jobId, statusAtLoad }: { jobId: string; statusAtLoad: JobStatus }) {
  const router = useRouter();
  // frozen at mount: router.refresh() passes a newer status, which must not reopen the stream
  const [initialStatus] = useState(statusAtLoad);
  const refreshedOnStart = useRef(false);

  const onEvent = (event: JobEvent) => {
    // re-render the server parts (facts, report) when the job starts and ends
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
            // retry or resume of the same pass, not a revision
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

// since is the worker's clock, now is the browser's; skew can make this slightly off
function Elapsed({ since }: { since?: string }) {
  const nowSec = useNowSeconds();
  if (!since || nowSec === 0) return <>running…</>;
  const s = Math.max(0, Math.floor(nowSec - Date.parse(since) / 1000));
  return <>running · {s < 60 ? `${s} s` : formatDuration(s * 1000)}</>;
}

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
