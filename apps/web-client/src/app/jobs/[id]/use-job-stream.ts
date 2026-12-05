"use client";

import type { JobEvent, JobStatus } from "@repo/shared-types";
import { useEffect, useEffectEvent, useReducer, useRef, useState } from "react";
import { jobStreamUrl } from "@/lib/api";
import { openJobStream } from "@/lib/job-stream-client";
import type { Connection } from "@/lib/job-stream-client";
import { applyEvent, emptyTimeline } from "@/lib/timeline";

export type { Connection };

export function useJobStream(
  jobId: string,
  initialStatus: JobStatus,
  onEvent: (event: JobEvent) => void,
) {
  const [timeline, dispatch] = useReducer(applyEvent, emptyTimeline);
  const [connection, setConnection] = useState<Connection>({ state: "connecting" });
  const reconnectNow = useRef<() => void>(() => {});
  // a new onEvent each render must not reopen the stream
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
    // skip the remaining backoff when the network comes back
    const onOnline = () => {
      if (stream.reconnecting) stream.reconnectNow();
    };
    window.addEventListener("online", onOnline);

    return () => {
      stream.close();
      window.removeEventListener("online", onOnline);
    };
  }, [jobId, initialStatus]);

  return { timeline, connection, reconnectNow: () => reconnectNow.current() };
}
