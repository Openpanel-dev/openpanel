import { createHash } from 'node:crypto';
import type { Redis } from '@openpanel/redis';

/**
 * A Lua script sent as EVALSHA, so the body crosses the wire only when Redis
 * has not cached it yet (NOSCRIPT → EVAL, which caches it).
 */
export function defineRedisScript(lua: string) {
  const sha = createHash('sha1').update(lua).digest('hex');

  return async (
    redis: Redis,
    keys: string[],
    args: string[]
  ): Promise<unknown> => {
    try {
      return await redis.evalsha(sha, keys.length, ...keys, ...args);
    } catch (error) {
      const isNotCached =
        error instanceof Error && error.message.startsWith('NOSCRIPT');
      if (!isNotCached) {
        throw error;
      }
      return await redis.eval(lua, keys.length, ...keys, ...args);
    }
  };
}

/** KEYS: the lock. ARGV: its owner. Both leave a lock someone else took alone. */
export const releaseLockScript = defineRedisScript(`
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`);

/**
 * KEYS: the lock, a list. ARGV: the lock's owner, the entry to remove from the
 * list. Returns -1 and removes nothing once someone else has the lock.
 */
export const removeUnderLockScript = defineRedisScript(`
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("lrem", KEYS[2], 0, ARGV[2])
else
  return -1
end
`);

/** ARGV[2]: the new TTL in seconds. */
export const extendLockScript = defineRedisScript(`
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("expire", KEYS[1], ARGV[2])
else
  return 0
end
`);

/**
 * KEYS: a batch's in-flight hash. ARGV: the batch id, the field to set. Returns
 * -1 and writes nothing once the batch was committed, so a late mark cannot
 * recreate the hash.
 */
export const markDoneScript = defineRedisScript(`
if redis.call("hget", KEYS[1], "id") == ARGV[1] then
  return redis.call("hset", KEYS[1], ARGV[2], 1)
else
  return -1
end
`);

/**
 * KEYS: the flush lock, the in-flight hash. ARGV: the lock's owner ('' when the
 * caller holds none), then the batch's field/value pairs. Records the batch
 * only for the lock's owner and never over a batch already in flight.
 */
export const startBatchScript = defineRedisScript(`
if ARGV[1] ~= "" and redis.call("get", KEYS[1]) ~= ARGV[1] then
  return 0
end
if redis.call("exists", KEYS[2]) == 1 then
  return 0
end
redis.call("hset", KEYS[2], unpack(ARGV, 2))
return 1
`);

/**
 * KEYS: the flush lock, the in-flight hash, the list. ARGV: the lock's owner
 * ('' when the caller holds none), the batch id, its size. Trims only the batch
 * it was given, so a second commit of it trims nothing.
 */
export const commitBatchScript = defineRedisScript(`
if ARGV[1] ~= "" and redis.call("get", KEYS[1]) ~= ARGV[1] then
  return 0
end
if redis.call("hget", KEYS[2], "id") ~= ARGV[2] then
  return 0
end
redis.call("ltrim", KEYS[3], ARGV[3], -1)
redis.call("del", KEYS[2])
return 1
`);

/**
 * KEYS: the flush lock, the in-flight hash. ARGV: the lock's owner ('' when the
 * caller holds none), the batch id. Drops only the batch this flush read.
 */
export const dropBatchScript = defineRedisScript(`
if ARGV[1] ~= "" and redis.call("get", KEYS[1]) ~= ARGV[1] then
  return 0
end
if redis.call("hget", KEYS[2], "id") ~= ARGV[2] then
  return 0
end
return redis.call("del", KEYS[2])
`);

/**
 * KEYS: the flush lock, the in-flight hash, the dead-letter list. ARGV: the
 * lock's owner ('' when the caller holds none), the batch id, the list's cap,
 * the oldest `atMs` to keep, the list's TTL in seconds, the number of in-flight
 * fields to mark, those fields, then the entries. Writes nothing for a flush
 * that no longer owns its batch.
 */
export const setAsideScript = defineRedisScript(`
if ARGV[1] ~= "" and redis.call("get", KEYS[1]) ~= ARGV[1] then
  return 0
end
if redis.call("hget", KEYS[2], "id") ~= ARGV[2] then
  return 0
end
local fieldCount = tonumber(ARGV[6])
-- Appended first: a failed append must leave no row marked as set aside.
redis.call("rpush", KEYS[3], unpack(ARGV, 7 + fieldCount))
for i = 7, 6 + fieldCount do
  redis.call("hset", KEYS[2], ARGV[i], 1)
end
redis.call("ltrim", KEYS[3], -tonumber(ARGV[3]), -1)
while true do
  local head = redis.call("lindex", KEYS[3], 0)
  if not head then
    break
  end
  local ok, entry = pcall(cjson.decode, head)
  local isExpired = ok and type(entry) == "table"
    and tonumber(entry.atMs) ~= nil
    and tonumber(entry.atMs) < tonumber(ARGV[4])
  if not isExpired then
    break
  end
  redis.call("lpop", KEYS[3])
end
redis.call("expire", KEYS[3], ARGV[5])
return 1
`);

/**
 * KEYS: a batch's in-flight hash. ARGV: the batch id, the chunk's done field,
 * then the rejection marks a run left that this run stored. Returns -1 and
 * writes nothing once the batch was committed.
 */
export const completeChunkScript = defineRedisScript(`
if redis.call("hget", KEYS[1], "id") ~= ARGV[1] then
  return -1
end
for i = 3, #ARGV do
  redis.call("hdel", KEYS[1], ARGV[i])
end
return redis.call("hset", KEYS[1], ARGV[2], 1)
`);
