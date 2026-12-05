import { describe, expect, it } from "vitest";
import { openJobStream } from "./job-stream-client";
import type { Connection, EventSourceLike } from "./job-stream-client";

const jobId = "3f1c2b8e-9a4d-4c6b-8f2e-1a2b3c4d5e6f";
const at = "2026-11-24T10:00:00.000Z";
const URL_ = `http://gateway.test/jobs/${jobId}/stream`;

/** An EventSource we drive by hand: open it, send events, fail it. */
class FakeEventSource implements EventSourceLike {
  onopen: EventSourceLike["onopen"] = null;
  onmessage: EventSourceLike["onmessage"] = null;
  onerror: EventSourceLike["onerror"] = null;
  closed = false;
  constructor(readonly url: string) {}
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.call(undefined as never, new Event("open"));
  }
  send(id: number, event: object) {
    const message = { data: JSON.stringify({ jobId, at, ...event }), lastEventId: String(id) };
    this.onmessage?.call(undefined as never, message as MessageEvent<string>);
  }
  fail() {
    this.onerror?.call(undefined as never, new Event("error"));
  }
}

/** Opens a stream with fakes everywhere; returns handles to inspect and drive it. */
function setup(finishedAtLoad = false) {
  const sources: FakeEventSource[] = [];
  const connections: Connection[] = [];
  const received: number[] = [];
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const stream = openJobStream({
    url: URL_,
    finishedAtLoad,
    onEvent: (id) => received.push(id),
    onConnection: (c) => connections.push(c),
    createEventSource: (url) => {
      const es = new FakeEventSource(url);
      sources.push(es);
      return es;
    },
    delayMs: (attempt) => attempt * 1000,
    isOnline: () => true,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) (timer as { cleared: boolean }).cleared = true;
    },
    now: () => 0,
  });
  const current = () => sources.at(-1)!;
  const fireTimer = () => {
    const timer = timers.findLast((t) => !t.cleared)!;
    timer.cleared = true;
    timer.fn();
  };
  return { stream, sources, connections, received, timers, current, fireTimer };
}

describe("openJobStream", () => {
  it("goes live on open and passes events through", () => {
    const s = setup();
    expect(s.current().url).toBe(URL_); // no resume point yet
    s.current().open();
    s.current().send(7, { type: "step_started", step: "researcher" });
    expect(s.connections.at(-1)).toEqual({ state: "live" });
    expect(s.received).toEqual([7]);
  });

  it("on an error: closes the stream, backs off, and resumes after the last event", () => {
    const s = setup();
    s.current().open();
    s.current().send(7, { type: "step_started", step: "researcher" });
    s.current().fail();

    // Closed by us, so the browser's own retry can't race ours.
    expect(s.sources[0]!.closed).toBe(true);
    expect(s.connections.at(-1)).toEqual({
      state: "reconnecting",
      attempt: 1,
      retryAt: 1000,
      offline: false,
    });

    s.fireTimer();
    expect(s.sources).toHaveLength(2);
    expect(s.current().url).toBe(`${URL_}?lastEventId=7`);
  });

  it("backs off longer on each consecutive failure, and resets once it opens", () => {
    const s = setup();
    s.current().fail();
    s.fireTimer();
    s.current().fail();
    expect(s.timers.map((t) => t.ms)).toEqual([1000, 2000]);
    s.fireTimer();
    s.current().open();
    s.current().fail();
    expect(s.timers.at(-1)!.ms).toBe(1000); // attempt 1 again
  });

  it("stops after the terminal event: a server-side close is not a failure", () => {
    const s = setup();
    s.current().open();
    s.current().send(9, { type: "completed" });
    s.current().fail(); // the server ended the response
    expect(s.connections.at(-1)).toEqual({ state: "closed" });
    expect(s.timers).toHaveLength(0);
  });

  it("doesn't reconnect to a job that was over at load (no terminal event to wait for)", () => {
    const s = setup(true);
    s.current().open();
    s.current().fail();
    expect(s.connections.at(-1)).toEqual({ state: "closed" });
    expect(s.sources).toHaveLength(1);
  });

  it("'Retry now' skips the wait, and cancels the pending timer", () => {
    const s = setup();
    s.current().fail();
    expect(s.stream.reconnecting).toBe(true);
    s.stream.reconnectNow();
    expect(s.connections.at(-1)).toEqual({ state: "connecting" });
    expect(s.sources).toHaveLength(2);
    expect(s.timers[0]!.cleared).toBe(true);
  });

  it("ignores malformed messages, and close() stops everything", () => {
    const s = setup();
    s.current().onmessage?.call(
      undefined as never,
      {
        data: "not json",
        lastEventId: "3",
      } as MessageEvent<string>,
    );
    s.current().send(4, { type: "no_such_event" });
    expect(s.received).toEqual([]);

    s.current().fail();
    s.stream.close();
    expect(s.timers[0]!.cleared).toBe(true);
    s.stream.reconnectNow(); // no-op once closed
    expect(s.sources).toHaveLength(1);
  });
});
