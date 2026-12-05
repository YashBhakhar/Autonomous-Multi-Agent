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

// keeps proxies from killing an idle stream
export const HEARTBEAT_MS = 15_000;

// subscribe and buffer first, then replay from postgres, then flush. replaying first
// would drop events published in between; this order can only duplicate, and ids dedupe.
@Injectable()
export class JobStreamService {
  private readonly logger = new Logger(JobStreamService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly subscriber: RedisSubscriber,
  ) {}

  // `job` must be read before subscribing; its status decides the close at the end
  stream(job: Job, lastEventId: number): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      let lastSentId = lastEventId;
      let replaying = true;
      const buffered: JobEventMessage[] = [];
      let stopListening: (() => void) | undefined;

      const send = ({ id, event }: JobEventMessage): void => {
        if (subscriber.closed || id <= lastSentId) return;
        lastSentId = id;
        subscriber.next({ id: String(id), data: event });
        if (isTerminalEvent(event)) subscriber.complete();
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
        stopListening = await this.subscriber.subscribe(jobEventsChannel(job.id), onMessage);
        if (subscriber.closed) return stopListening(); // client left while subscribing

        const rows = await this.db
          .select()
          .from(jobEvents)
          .where(and(eq(jobEvents.jobId, job.id), gt(jobEvents.id, lastEventId)))
          .orderBy(asc(jobEvents.id));
        for (const row of rows) send({ id: row.id, event: toJobEvent(row) });

        replaying = false;
        for (const message of buffered.splice(0)) send(message);

        // already finished but nothing terminal sent (client had it, or an old job):
        // close, nothing else will be published. the worker writes status and event together.
        if (job.status === "completed" || job.status === "failed") subscriber.complete();
      };

      start().catch((err: unknown) => subscriber.error(err));

      return () => {
        clearInterval(heartbeat);
        stopListening?.();
      };
    });
  }
}
