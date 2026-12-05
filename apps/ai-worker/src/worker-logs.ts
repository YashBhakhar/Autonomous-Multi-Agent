import { jobLogFields } from "@repo/ai-core";
import type { Logger } from "@repo/ai-core";
import type { Worker } from "bullmq";

// bullmq emits these outside the processor's log context, so each line adds the job fields itself
export function logWorkerLifecycle<Data, Result, Name extends string>(
  worker: Worker<Data, Result, Name>,
  log: Logger,
): void {
  const jobFields = (id: string | undefined) => (id ? jobLogFields(id) : {});
  worker.on("active", (job) => log.info(jobFields(job.id), "job active"));
  worker.on("completed", (job) => log.info(jobFields(job.id), "job completed"));
  // fires after every failed attempt, not just the last; job is undefined if it stalled and was lost
  worker.on("failed", (job, err) => {
    if (!job) return log.error({ err }, "job failed (job unknown)");
    const max = job.opts.attempts ?? 1;
    const gaveUp = job.finishedOn !== undefined; // set only when it reached `failed`
    log.error(
      { ...jobFields(job.id), err, attempt: job.attemptsMade, maxAttempts: max, gaveUp },
      gaveUp ? "attempt failed, giving up" : `attempt failed, retrying in ${job.delay} ms`,
    );
  });
  // lock expired and the job went back to wait; it will run again, hence the idempotent processor
  worker.on("stalled", (jobId) => log.warn(jobFields(jobId), "job stalled, back to wait"));
  // without an 'error' listener a redis connection error would crash the process
  worker.on("error", (err) => log.error({ err }, "worker error"));
}
