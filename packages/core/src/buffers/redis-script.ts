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
