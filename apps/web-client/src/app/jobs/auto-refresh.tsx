"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

// polls with router.refresh() rather than SSE: streams are per job, a list would need one per row
export function AutoRefresh({ active, everyMs = 5000 }: { active: boolean; everyMs?: number }) {
  const router = useRouter();

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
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
