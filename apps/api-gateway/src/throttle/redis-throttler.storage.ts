import type { ThrottlerStorage } from "@nestjs/throttler";
import type { Redis } from "ioredis";

/** What the guard expects back. Times are in SECONDS (the guard puts them in headers). */
export interface ThrottlerStorageRecord {
  totalHits: number;
  timeToExpire: number;
  isBlocked: boolean;
  timeToBlockExpire: number;
}

/**
 * One atomic step of a FIXED-WINDOW counter with a block, run inside Redis.
 *
 * KEYS[1] = hit counter for this caller + route, KEYS[2] = its block flag.
 * ARGV    = window ms, limit, block ms.
 * Returns { hits, ms left in the window, blocked 0/1, ms left in the block }.
 *
 * Why Lua: "read the count, compare, then increment" in three round trips is a
 * race. Two gateway instances could both read 4 and both let a 5th request
 * through. Redis runs a script without interleaving any other command, so the
 * whole check-and-increment is atomic across every gateway instance.
 */
const INCREMENT_SCRIPT = `
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local block = tonumber(ARGV[3])

-- Already blocked: refuse without counting, so hammering doesn't extend the block.
local blockLeft = redis.call('PTTL', KEYS[2])
if blockLeft > 0 then
  return { limit + 1, blockLeft, 1, blockLeft }
end

local hits = redis.call('INCR', KEYS[1])
if hits == 1 then
  -- First hit opens the window. The key deletes itself when the window ends.
  redis.call('PEXPIRE', KEYS[1], window)
end
local windowLeft = redis.call('PTTL', KEYS[1])

if hits > limit then
  if block > 0 then
    -- Start a block and reset the counter: a fresh window begins when the block ends.
    redis.call('SET', KEYS[2], '1', 'PX', block)
    redis.call('DEL', KEYS[1])
    return { hits, block, 1, block }
  end
  return { hits, windowLeft, 1, windowLeft }
end
return { hits, windowLeft, 0, 0 }
`;

const toSeconds = (ms: number) => Math.max(0, Math.ceil(ms / 1000));

/**
 * Redis storage for @nestjs/throttler. The built-in storage is a Map in the
 * gateway's memory, so each instance would count separately: with 3 instances
 * behind a load balancer, "5 per minute" really means 15, and a restart resets
 * every counter. Keeping the counters in Redis shares them between instances
 * and keeps them across restarts.
 *
 * (The community package @nest-lab/throttler-storage-redis does the same thing,
 * but its 1.x release only supports Nest ≤ 11.)
 */
export class RedisThrottlerStorage implements ThrottlerStorage {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = "throttle",
  ) {}

  async increment(
    key: string, // a sha256 of controller + handler + throttler name + tracker (IP)
    ttl: number, // window length, ms
    limit: number,
    blockDuration: number, // ms; the guard defaults it to ttl
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const base = `${this.prefix}:${throttlerName}:${key}`;
    // EVAL sends the script text each time. Fine at this scale; ioredis's
    // defineCommand() would cache it in Redis and call it by SHA (EVALSHA).
    const [hits, windowLeftMs, blocked, blockLeftMs] = (await this.redis.eval(
      INCREMENT_SCRIPT,
      2,
      `${base}:hits`,
      `${base}:blocked`,
      ttl,
      limit,
      blockDuration,
    )) as [number, number, number, number];

    return {
      totalHits: hits,
      timeToExpire: toSeconds(windowLeftMs),
      isBlocked: blocked === 1,
      timeToBlockExpire: toSeconds(blockLeftMs),
    };
  }
}
