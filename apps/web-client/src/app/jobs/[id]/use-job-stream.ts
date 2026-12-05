"use client";

import type { JobEvent, JobStatus } from "@repo/shared-types";
import { useEffect, useEffectEvent, useReducer, useRef, useState } from "react";
import { jobStreamUrl } from "@/lib/api";
import { openJobStream } from "@/lib/job-stream-client";
import type { Connection } from "@/lib/job-stream-client";
import { applyEvent, emptyTimeline } from "@/lib/timeline";

export type { Connection };

/**
 * Phase 9.2: React glue around `openJobStream` (lib/job-stream-client.ts,
 * which holds the reconnect logic): folds events into the timeline and
 * exposes the connection state for the indicator.
 *
 * Duplicates after a reconnect are harmless: the reducer ignores ids it has
 * already applied.
 *
 * @param onEvent Called after each event is applied (e.g. to refresh the
 *   server-rendered parts of the page). Always the LATEST callback: it's
 *   wrapped in useEffectEvent, so passing a new function doesn't reopen the stream.
 */
export function useJobStream(
  jobId: string,
  initialStatus: JobStatus,
  onEvent: (event: JobEvent) => void,
) {
  const [timeline, dispatch] = useReducer(applyEvent, emptyTimeline);
  const [connection, setConnection] = useState<Connection>({ state: "connecting" });
  const reconnectNow = useRef<() => void>(() => {});
  // useEffectEvent: a function the effect can call that always sees the
  // latest props, WITHOUT being an effect dependency.
  const handleEvent = useEffectEvent(onEvent);

  useEffect(() => {
    const stream = openJobStream({
      url: jobStreamUrl(jobId),
      finishedAtLoad: initialStatus === "completed" || initialStatus === "failed",
      onEvent: (id, event) => {
        dispatch({ id, event });
        handleEvent(event);
      },
      onConnection: setConnection,
    });
    reconnectNow.current = () => stream.reconnectNow();
    // The network came back: retry at once instead of waiting out the backoff.
    const onOnline = () => {
      if (stream.reconnecting) stream.reconnectNow();
    };
    window.addEventListener("online", onOnline);

    // Runs on unmount (and between React StrictMode's double-run in dev).
    return () => {
      stream.close();
      window.removeEventListener("online", onOnline);
    };
  }, [jobId, initialStatus]);

  return { timeline, connection, reconnectNow: () => reconnectNow.current() };
}
