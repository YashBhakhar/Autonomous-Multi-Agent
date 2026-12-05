import type { MessageEvent } from "@nestjs/common";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { jobEvents, toJobEvent } from "@repo/db";
import type { Database, Job } from "@repo/db";
import { JobEventMessageSchema, isTerminalEvent, jobEventsChannel } from "@repo/shared-types";
import type { JobEventMessage } from "@repo/shared-types";
import { and, asc, eq, gt } from "drizzle-orm";
import { Observable } from "rxjs";
import { DB } from "../database/database.module.js";
import { RedisSubscriber } from "../redis/redis-subscriber.js";

/** Comment line every 15 s so proxies/load balancers don't kill an idle stream. */
export const HEARTBEAT_MS = 15_000;

/**
 * Builds one SSE stream for one job: replay from job_events, then live from
 * Redis pub/sub, without gaps or duplicates.
 *
 * The order that makes it gap-free:
 *   1. SUBSCRIBE first, and BUFFER whatever arrives.
 *   2. Replay job_events rows with id > lastEventId from Postgres.
 *   3. Flush the buffer, skipping ids already sent, then go live.
 * Replay-then-subscribe would lose any event published between the SELECT and
 * the SUBSCRIBE. Subscribe-then-replay can only produce duplicates, and the
 * id check drops those.
 */
@Injectable()
export class JobStreamService {
  private readonly logger = new Logger(JobStreamService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly subscriber: RedisSubscriber,
  ) {}

  /**
   * @param job The job row, read BEFORE subscribing. Its status decides what
   *   happens when the replay holds no terminal event (see the end).
   * @param lastEventId Last event id the client already has (0 = none).
   */
  stream(job: Job, lastEventId: number): Observable<MessageEvent> {
    // Nest subscribes to this Observable when the response starts, and
    // unsubscribes (running the teardown returned below) when the client
    // disconnects or we call complete().
    return new Observable<MessageEvent>((subscriber) => {
      let lastSentId = lastEventId;
      let replaying = true;
      const buffered: JobEventMessage[] = [];
      let stopListening: (() => void) | undefined;

      const send = ({ id, event }: JobEventMessage): void => {
        if (subscriber.closed || id <= lastSentId) return; // duplicate: already sent
        lastSentId = id;
        // Becomes "id: 12\ndata: {...json...}\n\n" on the wire.
        subscriber.next({ id: String(id), data: event });
        if (isTerminalEvent(event)) subscriber.complete(); // ends the HTTP response
      };

      const onMessage = (raw: string): void => {
        const parsed = JobEventMessageSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) {
          this.logger.warn(`Ignoring malformed message for job ${job.id}`);
          return;
        }
        if (replaying) buffered.push(parsed.data);
        else send(parsed.data);
      };

      const heartbeat = setInterval(() => subscriber.next({ comment: "heartbeat" }), HEARTBEAT_MS);

      const start = async (): Promise<void> => {
        // 1. Subscribe (resolves once Redis confirms).
        stopListening = await this.subscriber.subscribe(jobEventsChannel(job.id), onMessage);
        if (subscriber.closed) return stopListening(); // client left while we waited

        // 2. Replay.
        const rows = await this.db
          .select()
          .from(jobEvents)
          .where(and(eq(jobEvents.jobId, job.id), gt(jobEvents.id, lastEventId)))
          .orderBy(asc(jobEvents.id));
        for (const row of rows) send({ id: row.id, event: toJobEvent(row) });

        // 3. Flush what arrived during the replay, then go live.
        replaying = false;
        for (const message of buffered.splice(0)) send(message);

        // The job had already finished when we read it, but no terminal event
        // was sent: either the client already has it (reconnect after the end),
        // or the job predates progress events (Phase 3.3 jobs). Nothing more
        // will ever be published, so close instead of waiting forever.
        // Safe because the worker commits status + terminal event together.
        if (job.status === "completed" || job.status === "failed") subscriber.complete();
      };

      start().catch((err: unknown) => subscriber.error(err));

      // Teardown: runs exactly once, whoever ended the stream.
      return () => {
        clearInterval(heartbeat);
        stopListening?.();
      };
    });
  }
}
