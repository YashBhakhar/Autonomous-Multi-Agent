import type { ReactNode } from "react";
import type { JobView } from "@/lib/api";
import { formatDateTime, formatDuration, isWebUrl, jobTiming } from "@/lib/format";

/**
 * Phase 9.1: the job's facts, from its row in Postgres: input, timing,
 * cache lookup, id. A Server Component, so it shows the row AS LOADED;
 * JobTimeline calls router.refresh() when the job starts and when it ends,
 * which re-renders this with the new timestamps.
 *
 * Status and tokens are NOT here: the timeline shows them LIVE from the
 * event stream (this card would be stale while the job runs).
 */
export function JobFacts({ job }: { job: JobView }) {
  const { queueMs, runMs, totalMs } = jobTiming(job);
  const hit = job.cacheStatus === "exact_hit" || job.cacheStatus === "semantic_hit";

  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 rounded-md border border-zinc-200 bg-white px-4 py-3 text-sm dark:border-zinc-800 dark:bg-zinc-900">
      {job.url && (
        <Fact label="Source">
          {isWebUrl(job.url) ? (
            // rel: the page we open gets no handle on this tab (noopener), no
            // Referer revealing our job URL (noreferrer), and no SEO credit.
            <a
              href={job.url}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="break-all underline underline-offset-2"
            >
              {job.url}
            </a>
          ) : (
            <span className="break-all">{job.url}</span>
          )}
        </Fact>
      )}

      <Fact label="Submitted">
        <time dateTime={job.createdAt}>{formatDateTime(job.createdAt)}</time>
      </Fact>

      {hit ? (
        // Nothing queued, nothing ran: the time that matters is the lookup.
        <Fact label="Answered">
          from the cache
          {job.cacheLookupMs != null && ` in ${formatDuration(job.cacheLookupMs)}`}
        </Fact>
      ) : (
        <>
          <Fact label="Waited in queue">
            {queueMs !== null ? formatDuration(queueMs) : "still waiting for a worker"}
          </Fact>
          <Fact label={job.status === "failed" ? "Ran until it failed" : "Ran for"}>
            {runMs !== null
              ? formatDuration(runMs)
              : job.startedAt
                ? `running since ${formatDateTime(job.startedAt)}`
                : "—"}
          </Fact>
          {totalMs !== null && <Fact label="Total">{formatDuration(totalMs)}</Fact>}
        </>
      )}

      <CacheFact job={job} />

      <Fact label="Job ID">
        <code className="break-all text-xs">{job.id}</code>
      </Fact>
    </dl>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-zinc-500">{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

/**
 * Phase 8.3: what the cache lookup did, so "why did this run, when I asked
 * something similar yesterday?" has an answer on the page. A hit's details
 * (which question, which job) are in the timeline's cache notice.
 */
function CacheFact({ job }: { job: JobView }) {
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  let text: string;
  switch (job.cacheStatus) {
    case "exact_hit":
      text = "exact hit: the same question was answered recently";
      break;
    case "semantic_hit":
      text = `semantic hit${job.cacheSimilarity != null ? ` (${pct(job.cacheSimilarity)} similar)` : ""}`;
      break;
    case "bypassed":
      text = "skipped on request: a fresh run, which will replace the cached answer";
      break;
    case "skipped":
      text = "exact miss; no similarity lookup (a demo run, or the semantic cache is off)";
      break;
    case "miss": {
      const sim = job.cacheSimilarity;
      const threshold = job.cacheThreshold;
      if (sim == null || threshold == null) {
        text = "miss: no earlier question to compare with";
      } else if (job.cacheBlockedBy) {
        text = `miss: the closest earlier question was ${pct(sim)} similar, but its ${job.cacheBlockedBy} differ`;
      } else {
        text = `miss: the closest earlier question was ${pct(sim)} similar (a hit needs ${pct(threshold)})`;
      }
      break;
    }
    default:
      return null; // jobs from before 8.3 have no lookup record
  }
  return <Fact label="Cache">{text}</Fact>;
}
