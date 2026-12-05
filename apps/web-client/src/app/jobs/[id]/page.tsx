import Link from "next/link";
import { notFound } from "next/navigation";
import { getJob, getJobSources } from "@/lib/api";
import { JobFacts } from "./job-facts";
import { JobTimeline } from "./job-timeline";
import { ReportView } from "./report-view";

/**
 * /jobs/[id]: a Server Component. It loads the job on the server (for the
 * header and facts, and a real 404 for unknown ids), then hands over to the
 * client component that streams live progress.
 */
export default async function JobPage({ params }: { params: Promise<{ id: string }> }) {
  // Next 16: route params are a Promise.
  const { id } = await params;
  const job = await getJob(id);
  if (!job) notFound();
  // 9.3: the text of the passages the report cites. A failure here mustn't
  // hide the report itself: it's shown without them, and the page says so.
  const passages =
    job.result != null
      ? await getJobSources(id).catch((error: unknown) => {
          console.error(error);
          return null;
        })
      : null;

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <Link href="/jobs" className="text-xs text-zinc-500 underline-offset-2 hover:underline">
          ← All jobs
        </Link>
        <p className="text-xs uppercase tracking-wide text-zinc-500">Research job</p>
        <h1 className="text-xl font-semibold tracking-tight">{job.query}</h1>
      </div>
      {/* 9.1: input, timing, cache lookup and id, from the jobs row. */}
      <JobFacts job={job} />
      {/* key: a different job gets a fresh component (and a fresh stream). */}
      <JobTimeline key={job.id} jobId={job.id} statusAtLoad={job.status} />
      {/* Present once the job completed. A job that completes while the page
          is open: JobTimeline refreshes this Server Component, which reloads
          the job with its result. */}
      {job.result != null && <ReportView result={job.result} passages={passages} />}
    </div>
  );
}
