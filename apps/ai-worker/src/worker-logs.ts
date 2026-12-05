import { jobLogFields } from "@repo/ai-core";
import type { Logger } from "@repo/ai-core";
import type { Worker } from "bullmq";

/**
 * Phase 11.3: the research worker's LIFECYCLE log lines (active, completed,
 * failed attempt, stalled, worker error). Used by main.ts, and by
 * `pnpm verify:logs`, which checks these lines carry jobId and traceId too.
 *
 * BullMQ emits these events OUTSIDE the job's log context (the processor's
 * withLogContext), so each line adds the job's fields itself. The BullMQ job
 * id IS the job id (the gateway enqueues with the row's id).
 */
export function logWorkerLifecycle<Data, Result, Name extends string>(
  worker: Worker<Data, Result, Name>,
  log: Logger,
): void {
  const jobFields = (id: string | undefined) => (id ? jobLogFields(id) : {});
  worker.on("active", (job) => log.info(jobFields(job.id), "job active"));
  worker.on("completed", (job) => log.info(jobFields(job.id), "job completed"));
  // Fires after EVERY failed attempt, not just the last one. By now BullMQ has
  // already incremented attemptsMade and either scheduled a retry (job state
  // `delayed`) or moved the job to `failed`. `job` can be undefined (e.g. a job
  // that stalled and was lost). (The failure BACKSTOP is in research-worker.ts.)
  worker.on("failed", (job, err) => {
    if (!job) return log.error({ err }, "job failed (job unknown)");
    const max = job.opts.attempts ?? 1;
    const gaveUp = job.finishedOn !== undefined; // set only when it reached `failed`
    log.error(
      { ...jobFields(job.id), err, attempt: job.attemptsMade, maxAttempts: max, gaveUp },
      gaveUp ? "attempt failed, giving up" : `attempt failed, retrying in ${job.delay} ms`,
    );
  });
  // A worker found a job whose lock expired (its worker died or froze) and put
  // it back in `wait`. It will run again: hence the idempotent processor.
  worker.on("stalled", (jobId) => log.warn(jobFields(jobId), "job stalled, back to wait"));
  // Without an 'error' listener, a Redis connection error would crash the process.
  worker.on("error", (err) => log.error({ err }, "worker error"));
}
