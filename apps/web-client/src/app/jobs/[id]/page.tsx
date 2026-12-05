import Link from "next/link";
import { notFound } from "next/navigation";
import { getJob, getJobSources } from "@/lib/api";
import { JobFacts } from "./job-facts";
import { JobTimeline } from "./job-timeline";
import { ReportView } from "./report-view";

export default async function JobPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const job = await getJob(id);
  if (!job) notFound();
  // a failure here still shows the report, just without the cited passages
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
      <JobFacts job={job} />
      {/* key resets the stream when navigating between jobs */}
      <JobTimeline key={job.id} jobId={job.id} statusAtLoad={job.status} />
      {/* JobTimeline calls router.refresh() on completion, which brings in the result */}
      {job.result != null && <ReportView result={job.result} passages={passages} />}
    </div>
  );
}
