import { useSyncExternalStore } from "react";

// One interval for the whole page, however many components show a live time.
const subscribe = (onTick: () => void) => {
  const timer = setInterval(onTick, 1000);
  return () => clearInterval(timer);
};

/**
 * The current time in whole SECONDS, re-rendering the caller once a second
 * (9.2: "running for 12 s", "retrying in 4 s"). Returns 0 during server
 * rendering and hydration: the server and the browser can't agree on "now",
 * so callers render nothing time-based until it's non-zero.
 *
 * useSyncExternalStore is React's hook for reading a value that lives
 * OUTSIDE React (here, the clock): no setState inside an effect, and no
 * hydration mismatch, because React uses the server snapshot (0) for the
 * first render in the browser too.
 */
export function useNowSeconds(): number {
  return useSyncExternalStore(
    subscribe,
    () => Math.floor(Date.now() / 1000),
    () => 0,
  );
}
