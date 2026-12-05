import type { Stats } from "@repo/shared-types";
import type { Metadata } from "next";
import Link from "next/link";
import { getStats } from "@/lib/api";
import {
  formatCompact,
  formatDateTime,
  formatDuration,
  formatNumber,
  formatPercent,
} from "@/lib/format";
import type { SearchParams } from "@/lib/job-filters";
import { describeStep } from "@/lib/pipeline";
import { STATS_RANGES, parseStatsRange } from "@/lib/stats-range";
import type { StatsRange } from "@/lib/stats-range";
import { BarList, Meter, Panel, StatTile } from "./charts";

export const metadata: Metadata = { title: "Stats · Research Engine" };

/** Under this many, a rate is shown with a "small sample" warning. */
const SMALL_SAMPLE = 20;
/** A job queued or running for longer than this is probably stuck. */
const STUCK_AFTER_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * /stats (Phase 9.4): how the system is doing, for the jobs submitted in a
 * window: cache hit rate, tokens spent vs saved, time per step, failures.
 * A Server Component: the numbers come from `GET /stats` (Postgres) on every
 * request, and the window lives in the URL (`?range=30d`), like /jobs.
 */
export default async function StatsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const range = parseStatsRange(await searchParams);
  const stats = await getStats(range.days);
  const lookups = stats.cache.exactHits + stats.cache.semanticHits + stats.cache.misses;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">Stats</h1>
          <p className="text-xs text-zinc-500">
            {formatNumber(stats.jobs.total)} job{stats.jobs.total === 1 ? "" : "s"} submitted{" "}
            {range.days === null ? "so far" : `in the last ${range.label}`} · as of{" "}
            {formatDateTime(stats.generatedAt)}
          </p>
        </div>
        <RangeTabs current={range} />
      </div>

      <StuckWarning stats={stats} />

      {stats.jobs.total === 0 ? (
        <p className="text-sm text-zinc-500">
          No jobs in this window. Try a longer one, or <Link href="/">submit a question</Link>.
        </p>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <StatTile
              label="Cache hit rate"
              value={formatPercent(stats.cache.hitRate)}
              detail={
                <>
                  {formatNumber(stats.cache.exactHits + stats.cache.semanticHits)} of{" "}
                  {formatNumber(lookups)} lookups answered from the cache (
                  {formatNumber(stats.cache.exactHits)} identical,{" "}
                  {formatNumber(stats.cache.semanticHits)} similar)
                  <SmallSample n={lookups} />
                </>
              }
            >
              <Meter value={stats.cache.hitRate} label="Cache hit rate" />
            </StatTile>

            <StatTile
              label="Tokens saved by the cache"
              value={formatCompact(stats.tokens.saved)}
              detail={
                <>
                  {formatPercent(stats.tokens.savedShare)} of all the work ·{" "}
                  {formatCompact(stats.tokens.spent)} spent ({formatCompact(stats.tokens.prompt)}{" "}
                  in, {formatCompact(stats.tokens.completion)} out). Saved is an estimate: what the
                  original jobs spent.
                </>
              }
            >
              <Meter value={stats.tokens.savedShare} label="Share of tokens saved" />
            </StatTile>

            <StatTile
              label="Failure rate"
              value={formatPercent(stats.failures.rate)}
              detail={
                <>
                  {formatNumber(stats.failures.failed)} of{" "}
                  {formatNumber(stats.failures.finishedRuns)} finished runs failed (cache answers
                  can&apos;t fail, so they aren&apos;t counted)
                  <SmallSample n={stats.failures.finishedRuns} />
                </>
              }
            />

            <StatTile
              label="Median time to a report"
              value={
                stats.latency.runAnswerP50Ms === null
                  ? "—"
                  : formatDuration(stats.latency.runAnswerP50Ms)
              }
              detail={
                <>
                  When the agents run. 1 in 20 takes longer than{" "}
                  {stats.latency.runAnswerP95Ms === null
                    ? "—"
                    : formatDuration(stats.latency.runAnswerP95Ms)}
                  . Median wait for a worker:{" "}
                  {stats.latency.queueP50Ms === null
                    ? "—"
                    : formatDuration(stats.latency.queueP50Ms)}
                  .
                </>
              }
            />
          </div>

          <AnswerTimes stats={stats} />
          <StepTimes stats={stats} />
          <Failures stats={stats} />

          {stats.cache.untracked > 0 && (
            <p className="text-xs text-zinc-500">
              {formatNumber(stats.cache.untracked)} job{stats.cache.untracked === 1 ? "" : "s"} from
              before cache tracking (Phase 8.3) {stats.cache.untracked === 1 ? "is" : "are"} left
              out of the hit rate.
              {stats.cache.bypassed + stats.cache.skipped > 0 &&
                ` ${formatNumber(stats.cache.bypassed + stats.cache.skipped)} skipped the cache on purpose ("Skip the cache", or a demo run).`}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** The window, as links: the URL is the state (shareable, Back works). */
function RangeTabs({ current }: { current: StatsRange }) {
  return (
    <nav aria-label="Time window" className="flex gap-1 text-sm">
      {STATS_RANGES.map((range) => {
        const active = range.key === current.key;
        return (
          <Link
            key={range.key}
            href={range.key === "7d" ? "/stats" : `/stats?range=${range.key}`}
            aria-current={active ? "page" : undefined}
            className={
              active
                ? "rounded-md bg-zinc-900 px-2.5 py-1 text-white dark:bg-zinc-100 dark:text-zinc-900"
                : "rounded-md px-2.5 py-1 text-zinc-600 hover:bg-zinc-200 dark:text-zinc-400 dark:hover:bg-zinc-800"
            }
          >
            {range.label}
          </Link>
        );
      })}
    </nav>
  );
}

/** A rate over a few events is mostly noise: say so next to it. */
function SmallSample({ n }: { n: number }) {
  if (n === 0 || n >= SMALL_SAMPLE) return null;
  return <span className="text-amber-700 dark:text-amber-400"> · small sample</span>;
}

/**
 * Jobs that never finish don't show up as failures: they just sit there.
 * The oldest open job's age is the signal (the 9.1 data note: two seed rows
 * and a job from 17 Nov are stuck in `queued`/`running`).
 */
function StuckWarning({ stats }: { stats: Stats }) {
  const { inProgress, oldestInProgressAt } = stats.jobs;
  if (inProgress === 0 || !oldestInProgressAt) return null;
  const age = Date.parse(stats.generatedAt) - Date.parse(oldestInProgressAt);
  if (age < STUCK_AFTER_MS) {
    return (
      <p className="text-xs text-zinc-500">
        {formatNumber(inProgress)} job{inProgress === 1 ? "" : "s"} in progress right now.
      </p>
    );
  }
  return (
    <p
      role="status"
      className="rounded-md border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
    >
      <span aria-hidden>⚠ </span>
      <span className="font-medium">Possibly stuck:</span> {formatNumber(inProgress)} job
      {inProgress === 1 ? " is" : "s are"} still queued or running, the oldest for{" "}
      {age >= 2 * DAY_MS ? `${Math.floor(age / DAY_MS)} days` : formatDuration(age)}.{" "}
      <Link href="/jobs?status=queued" className="underline underline-offset-2">
        Queued
      </Link>
      {" · "}
      <Link href="/jobs?status=running" className="underline underline-offset-2">
        Running
      </Link>
    </p>
  );
}

/** The cache's value in one picture: a run vs a cache answer, on one scale. */
function AnswerTimes({ stats }: { stats: Stats }) {
  const { runAnswerP50Ms: run, cacheAnswerP50Ms: cache } = stats.latency;
  if (run === null && cache === null) return null;
  return (
    <Panel
      title="Agents vs cache"
      note="Median time from submitting the question to the report, the cache lookup included."
    >
      <BarList
        label="Median time to a report"
        rows={[
          { label: "Agents ran", value: run, text: run === null ? "no data" : formatDuration(run) },
          {
            label: "From the cache",
            value: cache,
            text: cache === null ? "no cache answers yet" : formatDuration(cache),
          },
        ]}
      />
    </Panel>
  );
}

/** Where the time goes: the median per agent, and the full numbers in a table. */
function StepTimes({ stats }: { stats: Stats }) {
  if (stats.steps.length === 0) return null;
  const ms = (value: number | null) => (value === null ? "—" : formatDuration(value));
  return (
    <Panel
      title="Time per step"
      note="Median per pass. A revision is another Analyst and Critic pass. Tokens include retries and repairs."
    >
      <BarList
        label="Median time per step"
        rows={stats.steps.map((s) => ({
          label: describeStep(s.step, 1).title,
          value: s.p50Ms,
          text: s.p50Ms === null ? "no completed pass" : formatDuration(s.p50Ms),
          hint: `95th percentile ${ms(s.p95Ms)} · slowest ${ms(s.maxMs)}`,
        }))}
      />
      <div className="overflow-x-auto">
        <table className="w-full text-right text-xs tabular-nums">
          <caption className="sr-only">Time and tokens per step</caption>
          <thead className="text-zinc-500">
            <tr className="border-b border-zinc-200 dark:border-zinc-800">
              <th scope="col" className="py-1.5 pr-3 text-left font-normal">
                Step
              </th>
              <th scope="col" className="px-2 py-1.5 font-normal">
                Passes
              </th>
              <th scope="col" className="px-2 py-1.5 font-normal">
                Median
              </th>
              <th scope="col" className="px-2 py-1.5 font-normal">
                95th pct
              </th>
              <th scope="col" className="px-2 py-1.5 font-normal">
                Average
              </th>
              <th scope="col" className="px-2 py-1.5 font-normal">
                Slowest
              </th>
              <th scope="col" className="py-1.5 pl-2 font-normal">
                Tokens / pass
              </th>
            </tr>
          </thead>
          <tbody>
            {stats.steps.map((s) => (
              <tr key={s.step} className="border-b border-zinc-100 dark:border-zinc-800/60">
                <th scope="row" className="py-1.5 pr-3 text-left font-medium">
                  {describeStep(s.step, 1).title}
                </th>
                <td className="px-2 py-1.5">{formatNumber(s.passes)}</td>
                <td className="px-2 py-1.5">{ms(s.p50Ms)}</td>
                <td className="px-2 py-1.5">{ms(s.p95Ms)}</td>
                <td className="px-2 py-1.5">{ms(s.avgMs)}</td>
                <td className="px-2 py-1.5">{ms(s.maxMs)}</td>
                <td className="py-1.5 pl-2">
                  {s.passes > 0 ? formatNumber(Math.round(s.tokens / s.passes)) : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

/** Why jobs failed, most common first (grouped by the error's category). */
function Failures({ stats }: { stats: Stats }) {
  const { reasons } = stats.failures;
  if (reasons.length === 0) return null;
  return (
    <Panel
      title="Why jobs failed"
      note={
        <>
          Grouped by cause.{" "}
          <Link href="/jobs?status=failed" className="underline underline-offset-2">
            See the failed jobs
          </Link>
        </>
      }
    >
      <BarList
        label="Failures by cause"
        rows={reasons.map((r) => ({
          label: r.reason,
          value: r.count,
          text: formatNumber(r.count),
          hint: r.reason, // the label column truncates long causes
        }))}
      />
    </Panel>
  );
}
