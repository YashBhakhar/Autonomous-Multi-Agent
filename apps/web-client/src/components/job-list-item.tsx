import Link from "next/link";
import { StatusBadge } from "@/components/status-badge";
import type { JobSummaryView } from "@/lib/api";
import { formatDateTime, formatDuration, formatNumber, hostname, jobTiming } from "@/lib/format";

/**
 * One job in a list (the /jobs page and the home page's "Recent jobs").
 * No hooks, no "use client": it renders on the server, so its dates are
 * formatted once, in one timezone (see formatDateTime).
 */
export function JobListItem({ job }: { job: JobSummaryView }) {
  const cached = job.cacheStatus === "exact_hit" || job.cacheStatus === "semantic_hit";
  const tokens = job.promptTokens + job.completionTokens;
  return (
    <li>
      <Link
        href={`/jobs/${job.id}`}
        className="block space-y-1 px-4 py-3 text-sm hover:bg-zinc-50 dark:hover:bg-zinc-800"
      >
        <div className="flex items-center justify-between gap-4">
          <span className="truncate font-medium">{job.query}</span>
          <StatusBadge status={job.status} />
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
          <time dateTime={job.createdAt}>{formatDateTime(job.createdAt)}</time>
          <span>{durationText(job)}</span>
          {cached ? (
            <span className="rounded bg-sky-100 px-1.5 py-0.5 text-sky-800 dark:bg-sky-950 dark:text-sky-300">
              ⚡ cached{job.tokensSaved > 0 ? ` · ${formatNumber(job.tokensSaved)} saved` : ""}
            </span>
          ) : (
            tokens > 0 && <span>{formatNumber(tokens)} tokens</span>
          )}
          {job.url && <span className="truncate">{hostname(job.url)}</span>}
        </div>
      </Link>
    </li>
  );
}

function durationText(job: JobSummaryView): string {
  const { totalMs } = jobTiming(job);
  if (job.status === "queued") return "waiting for a worker";
  if (job.status === "running") return "running";
  // A failed job is "failed after 2 min": how long until it gave up.
  if (totalMs === null) return job.status; // finished, but no finishedAt (very old rows)
  return job.status === "failed"
    ? `failed after ${formatDuration(totalMs)}`
    : formatDuration(totalMs);
}
