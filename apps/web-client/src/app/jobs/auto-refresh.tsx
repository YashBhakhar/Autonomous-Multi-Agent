"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * Keeps a server-rendered list fresh while it shows jobs that can still
 * change (queued or running), by POLLING: `router.refresh()` re-runs the
 * page's Server Components (one GET /jobs) and React patches in what changed.
 * Scroll position and the search box's text are kept; it's not a reload.
 *
 * Why poll, when the job page has SSE? A stream is per job; a list would
 * need one per row, or a new "all jobs" channel. A refresh every few seconds,
 * only while something is active, only while the tab is visible, is one
 * cheap query: the simplest thing that works at this scale.
 */
export function AutoRefresh({ active, everyMs = 5000 }: { active: boolean; everyMs?: number }) {
  const router = useRouter();

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      // A background tab doesn't need fresh data; it refreshes when shown.
      if (document.visibilityState === "visible") router.refresh();
    }, everyMs);
    const onShow = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [active, everyMs, router]);

  if (!active) return null;
  return (
    <p className="flex items-center gap-1.5 text-xs text-zinc-500">
      <span aria-hidden className="size-2 animate-pulse rounded-full bg-blue-500" />
      Updating every {everyMs / 1000} s while jobs are queued or running
    </p>
  );
}
