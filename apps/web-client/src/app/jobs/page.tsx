import type { JobStatus } from "@repo/shared-types";
import Form from "next/form";
import Link from "next/link";
import { JobListItem } from "@/components/job-list-item";
import { InvalidListQueryError, listJobs } from "@/lib/api";
import type { JobListFilters, JobListPage } from "@/lib/api";
import { jobsHref, MAX_SEARCH_LENGTH, parseJobFilters } from "@/lib/job-filters";
import type { SearchParams } from "@/lib/job-filters";
import { AutoRefresh } from "./auto-refresh";

const PAGE_SIZE = 20;

const STATUS_TABS: { label: string; status?: JobStatus }[] = [
  { label: "All" },
  { label: "Queued", status: "queued" },
  { label: "Running", status: "running" },
  { label: "Completed", status: "completed" },
  { label: "Failed", status: "failed" },
];

/** What went wrong loading the list, if anything. */
type Loaded = { page: JobListPage } | { problem: "bad-cursor" | "unreachable" };

/**
 * /jobs (Phase 9.1): every job, newest first, filterable by status and by
 * text in the question, 20 per page.
 *
 * A Server Component, and the URL is its only state: `?status=failed&q=rag`.
 * Filtering is navigation (a link or a GET form), so there is no client
 * state to keep in sync, and every view can be bookmarked or shared.
 * Reading `searchParams` makes the page render on every request.
 */
export default async function JobsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const filters = parseJobFilters(await searchParams);

  let loaded: Loaded;
  try {
    loaded = { page: await listJobs(filters, PAGE_SIZE) };
  } catch (err) {
    loaded = { problem: err instanceof InvalidListQueryError ? "bad-cursor" : "unreachable" };
  }

  return (
    <div className="space-y-6">
      <div className="flex items-baseline justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight">Jobs</h1>
        <Link href="/" className="text-sm underline underline-offset-2">
          New job
        </Link>
      </div>

      <Filters filters={filters} />

      {"problem" in loaded ? (
        <Problem problem={loaded.problem} filters={filters} />
      ) : (
        <Results page={loaded.page} filters={filters} />
      )}
    </div>
  );
}

function Filters({ filters }: { filters: JobListFilters }) {
  return (
    <div className="space-y-3">
      {/* Status tabs: plain links. Changing the status keeps the search text
          and drops the cursor (a new filter starts at the newest job). */}
      <nav aria-label="Filter by status" className="flex flex-wrap gap-1.5">
        {STATUS_TABS.map(({ label, status }) => {
          const current = filters.status === status;
          return (
            <Link
              key={label}
              href={jobsHref({ status, q: filters.q })}
              aria-current={current ? "page" : undefined}
              className={`rounded-full px-3 py-1 text-sm ${
                current
                  ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                  : "border border-zinc-300 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
              }`}
            >
              {label}
            </Link>
          );
        })}
      </nav>

      {/* next/form with a string action = a GET form: submitting navigates to
          /jobs?q=…&status=… on the client, without a full page reload. It
          still works as a plain HTML form before JavaScript loads. */}
      <Form action="/jobs" className="flex gap-2" role="search">
        {filters.status && <input type="hidden" name="status" value={filters.status} />}
        <input
          // key: Back/Forward or "Clear" changes q without remounting the
          // page; a new key resets the box to the URL's value.
          key={filters.q ?? ""}
          name="q"
          type="search"
          defaultValue={filters.q}
          maxLength={MAX_SEARCH_LENGTH}
          placeholder="Search questions…"
          aria-label="Search questions"
          className="w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm outline-none focus:border-zinc-500 focus:ring-2 focus:ring-zinc-200 dark:border-zinc-700 dark:bg-zinc-900 dark:focus:ring-zinc-800"
        />
        <button
          type="submit"
          className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
        >
          Search
        </button>
      </Form>
    </div>
  );
}

function Results({ page, filters }: { page: JobListPage; filters: JobListFilters }) {
  const active = page.jobs.some((job) => job.status === "queued" || job.status === "running");
  const filtered = Boolean(filters.status || filters.q);

  if (page.jobs.length === 0) {
    return (
      <p className="text-sm text-zinc-500">
        {filtered ? "No jobs match these filters. " : "No jobs yet. "}
        {filtered && (
          <Link href="/jobs" className="underline underline-offset-2">
            Show all jobs
          </Link>
        )}
      </p>
    );
  }

  return (
    <section className="space-y-3">
      <AutoRefresh active={active} />
      <ul className="divide-y divide-zinc-200 rounded-md border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
        {page.jobs.map((job) => (
          <JobListItem key={job.id} job={job} />
        ))}
      </ul>

      {/* Keyset pagination only knows "the rows AFTER this one", so there is
          "older" and "back to the newest", but no page numbers. The browser's
          Back button returns to the previous page. */}
      <nav aria-label="Pages" className="flex justify-between text-sm">
        {filters.cursor ? (
          <Link
            href={jobsHref({ ...filters, cursor: undefined })}
            className="underline underline-offset-2"
          >
            ← Newest
          </Link>
        ) : (
          <span />
        )}
        {page.nextCursor && (
          <Link
            href={jobsHref({ ...filters, cursor: page.nextCursor })}
            className="underline underline-offset-2"
          >
            Older jobs →
          </Link>
        )}
      </nav>
    </section>
  );
}

function Problem({
  problem,
  filters,
}: {
  problem: "bad-cursor" | "unreachable";
  filters: JobListFilters;
}) {
  return (
    <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
      {problem === "bad-cursor" ? (
        <>
          This page link isn&apos;t valid (it may have been cut short when copied).{" "}
          <Link
            href={jobsHref({ ...filters, cursor: undefined })}
            className="underline underline-offset-2"
          >
            Go to the newest jobs
          </Link>
        </>
      ) : (
        "Couldn't load jobs: is the gateway running?"
      )}
    </p>
  );
}
