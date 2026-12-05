import { useSyncExternalStore } from "react";

const subscribe = (onTick: () => void) => {
  const timer = setInterval(onTick, 1000);
  return () => clearInterval(timer);
};

// returns 0 on the server and during hydration so "now" can't cause a mismatch;
// callers render nothing time-based until it's non-zero
export function useNowSeconds(): number {
  return useSyncExternalStore(
    subscribe,
    () => Math.floor(Date.now() / 1000),
    () => 0,
  );
}
