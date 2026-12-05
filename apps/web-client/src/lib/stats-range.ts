import type { SearchParams } from "./job-filters";

/** The windows the stats page offers (9.4): `?range=1d|7d|30d|all`. */
export const STATS_RANGES = [
  { key: "1d", label: "24 hours", days: 1 },
  { key: "7d", label: "7 days", days: 7 },
  { key: "30d", label: "30 days", days: 30 },
  { key: "all", label: "All time", days: null },
] as const;
export type StatsRange = (typeof STATS_RANGES)[number];

/** 7 days: long enough to have data, short enough to show the current state. */
export const DEFAULT_STATS_RANGE = STATS_RANGES[1];

/** `?range=…` → a window. Anything else (a typo, an array) → the default, never an error. */
export function parseStatsRange(params: SearchParams): StatsRange {
  const value = params.range;
  const key = Array.isArray(value) ? value[0] : value;
  return STATS_RANGES.find((r) => r.key === key) ?? DEFAULT_STATS_RANGE;
}
