import Link from "next/link";
import { connection } from "next/server";
import { JobListItem } from "@/components/job-list-item";
import { listJobs } from "@/lib/api";
import type { JobSummaryView } from "@/lib/api";
import { NewJobForm } from "./new-job-form";

export default async function HomePage() {
  // opt out of prerendering, otherwise next build calls the gateway at build time
  await connection();

  const jobs: JobSummaryView[] | null = await listJobs({}, 5)
    .then((page) => page.jobs)
    .catch(() => null);

  return (
    <div className="space-y-10">
      <section className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight">New research job</h1>
        <NewJobForm />
      </section>

      <section className="space-y-3">
        <div className="flex items-baseline justify-between">
          <h2 className="text-sm font-medium uppercase tracking-wide text-zinc-500">Recent jobs</h2>
          <Link href="/jobs" className="text-sm underline underline-offset-2">
            All jobs →
          </Link>
        </div>
        {jobs === null ? (
          <p className="text-sm text-zinc-500">Couldn&apos;t load jobs: is the gateway running?</p>
        ) : jobs.length === 0 ? (
          <p className="text-sm text-zinc-500">No jobs yet.</p>
        ) : (
          <ul className="divide-y divide-zinc-200 rounded-md border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
            {jobs.map((job) => (
              <JobListItem key={job.id} job={job} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
