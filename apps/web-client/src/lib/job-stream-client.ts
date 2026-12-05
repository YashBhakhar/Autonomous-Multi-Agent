import type { JobEvent } from "@repo/shared-types";
import { JobEventSchema, isTerminalEvent } from "@repo/shared-types";
import { reconnectDelayMs } from "./reconnect";

export type Connection =
  | { state: "connecting" }
  | { state: "live" }
  /** retryAt is epoch ms */
  | { state: "reconnecting"; attempt: number; retryAt: number; offline: boolean }
  | { state: "closed" };

export interface EventSourceLike {
  onopen: ((this: never, ev: Event) => unknown) | null;
  onmessage: ((this: never, ev: MessageEvent<string>) => unknown) | null;
  onerror: ((this: never, ev: Event) => unknown) | null;
  close(): void;
}

export interface JobStreamOptions {
  url: string;
  finishedAtLoad: boolean;
  onEvent: (id: number, event: JobEvent) => void;
  onConnection: (connection: Connection) => void;
  // test seams
  createEventSource?: (url: string) => EventSourceLike;
  delayMs?: (attempt: number) => number;
  isOnline?: () => boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  now?: () => number;
}

// EventSource only auto-retries network errors and gives up for good after an HTTP error,
// so reconnect manually. A new EventSource can't send Last-Event-ID, hence ?lastEventId=.
export function openJobStream(options: JobStreamOptions) {
  const {
    url,
    finishedAtLoad,
    onEvent,
    onConnection,
    createEventSource = (u) => new EventSource(u) as unknown as EventSourceLike,
    delayMs = reconnectDelayMs,
    isOnline = () => navigator.onLine,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    now = Date.now,
  } = options;

  let source: EventSourceLike | null = null;
  let retryTimer: unknown;
  let lastEventId = 0;
  let attempt = 0;
  let stopped = false;

  const connect = () => {
    clearTimer(retryTimer);
    source?.close();
    const target = new URL(url);
    if (lastEventId > 0) target.searchParams.set("lastEventId", String(lastEventId));
    const es = createEventSource(target.toString());
    source = es;

    es.onopen = () => {
      attempt = 0;
      onConnection({ state: "live" });
    };

    es.onmessage = (message) => {
      let data: unknown;
      try {
        data = JSON.parse(message.data);
      } catch {
        return;
      }
      const parsed = JobEventSchema.safeParse(data);
      if (!parsed.success) return;
      const id = Number(message.lastEventId);
      lastEventId = Math.max(lastEventId, id);
      onEvent(id, parsed.data);

      // close before the server ends the response, or EventSource treats it as a drop
      if (isTerminalEvent(parsed.data)) {
        stopped = true;
        es.close();
        onConnection({ state: "closed" });
      }
    };

    es.onerror = () => {
      es.close(); // stop the browser's own retry racing ours
      if (stopped) return;
      // old finished jobs may have no terminal event; the server just replays and ends
      if (finishedAtLoad) {
        stopped = true;
        onConnection({ state: "closed" });
        return;
      }
      attempt++;
      const delay = delayMs(attempt);
      onConnection({
        state: "reconnecting",
        attempt,
        retryAt: now() + delay,
        offline: !isOnline(),
      });
      retryTimer = setTimer(connect, delay);
    };
  };

  connect();

  return {
    reconnectNow() {
      if (stopped) return;
      onConnection({ state: "connecting" });
      connect();
    },
    get reconnecting() {
      return attempt > 0 && !stopped;
    },
    close() {
      stopped = true;
      clearTimer(retryTimer);
      source?.close();
    },
  };
}
