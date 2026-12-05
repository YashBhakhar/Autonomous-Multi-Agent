import type { ThrottlerStorage } from "@nestjs/throttler";
import type { Redis } from "ioredis";

// times are in seconds (they go into headers)
export interface ThrottlerStorageRecord {
  totalHits: number;
  timeToExpire: number;
  isBlocked: boolean;
  timeToBlockExpire: number;
}

// fixed-window counter with a block, as lua so check-and-increment is atomic across instances.
// KEYS = [hits, blocked], ARGV = [window ms, limit, block ms]
// returns [hits, window ms left, blocked 0/1, block ms left]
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

// the default in-memory storage counts per instance and resets on restart.
// @nest-lab/throttler-storage-redis 1.x only supports nest <= 11.
export class RedisThrottlerStorage implements ThrottlerStorage {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = "throttle",
  ) {}

  async increment(
    key: string,
    ttl: number, // window length, ms
    limit: number,
    blockDuration: number, // ms; the guard defaults it to ttl
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const base = `${this.prefix}:${throttlerName}:${key}`;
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
