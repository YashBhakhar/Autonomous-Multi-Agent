/**
 * Phase 9.2: how long to wait before reconnecting attempt `attempt` (1, 2, …).
 *
 * EXPONENTIAL BACKOFF: 1 s, 2 s, 4 s, 8 s, … capped at 30 s. A gateway that is
 * down for a minute gets a handful of attempts, not sixty.
 *
 * JITTER: a random part of the wait. When the gateway restarts, every open
 * job page lost its stream at the same moment. Without jitter they would all
 * reconnect at the same moments too (1 s, 2 s, 4 s later), in bursts that
 * can knock over a gateway that is still starting: a "thundering herd".
 * "Equal jitter": half the delay is fixed, half is random, so the wait is
 * never near zero but the clients spread out.
 *
 * `random` is a parameter so tests can pass a fixed value.
 */
export function reconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(30_000, 1000 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base / 2 + random() * (base / 2));
}
