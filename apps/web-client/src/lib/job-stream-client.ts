import type { JobEvent } from "@repo/shared-types";
import { JobEventSchema, isTerminalEvent } from "@repo/shared-types";
import { reconnectDelayMs } from "./reconnect";

export type Connection =
  | { state: "connecting" }
  | { state: "live" }
  /** Lost. `retryAt` = when the next attempt starts (ms since epoch). */
  | { state: "reconnecting"; attempt: number; retryAt: number; offline: boolean }
  /** The job ended (or was already over): no more events will come. */
  | { state: "closed" };

/** The parts of the browser's EventSource we use (a fake one in tests). */
export interface EventSourceLike {
  onopen: ((this: never, ev: Event) => unknown) | null;
  onmessage: ((this: never, ev: MessageEvent<string>) => unknown) | null;
  onerror: ((this: never, ev: Event) => unknown) | null;
  close(): void;
}

export interface JobStreamOptions {
  /** The stream URL without a resume point (`…/jobs/:id/stream`). */
  url: string;
  /** The job was completed/failed when the page loaded. */
  finishedAtLoad: boolean;
  onEvent: (id: number, event: JobEvent) => void;
  onConnection: (connection: Connection) => void;
  // Injected so tests can control them; the browser's by default.
  createEventSource?: (url: string) => EventSourceLike;
  delayMs?: (attempt: number) => number;
  isOnline?: () => boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  now?: () => number;
}

/**
 * Phase 9.2: one job's SSE stream, with reconnection that WE control.
 * Plain TypeScript (no React), so it's unit-tested with a fake EventSource;
 * the `useJobStream` hook wraps it.
 *
 * Why not leave reconnecting to the browser? EventSource retries by itself
 * only after a NETWORK error. After an HTTP error (a 500 while Postgres is
 * down, a proxy's 502 during a deploy) it gives up for good: one `error`
 * event, readyState CLOSED, no more attempts (measured with a spec
 * EventSource in 9.2). The page would say "Reconnecting…" forever.
 * So on ANY error we close the stream and open a new one after a backoff
 * (reconnect.ts), passing the last event id we got as `?lastEventId=`:
 * a new EventSource can't set the Last-Event-ID header itself.
 */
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
  let attempt = 0; // consecutive failures since the last successful open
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
      // Validate: the stream is a boundary, like any API response.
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

      // When the server ends the response, EventSource would treat it as a
      // drop and reconnect. After the terminal event, we close first.
      if (isTerminalEvent(parsed.data)) {
        stopped = true;
        es.close();
        onConnection({ state: "closed" });
      }
    };

    es.onerror = () => {
      es.close(); // take over from the browser's own retry (see above)
      if (stopped) return;
      // A job that was over at load but has no terminal event (created
      // before Phase 3.4): the server replayed what exists and ended.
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
    /** "Retry now", or the network came back: don't wait out the backoff. */
    reconnectNow() {
      if (stopped) return;
      onConnection({ state: "connecting" });
      connect();
    },
    /** True while a reconnect is pending (for the `online` event). */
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
