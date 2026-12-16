import { beforeEach, describe, expect, it } from 'bun:test';
import { getRedisCache } from '@openpanel/redis';
import { stubBufferDeps } from '../../test/buffer-fixtures';
import { testCoreConfig } from '../../test/config-fixture';
import { BaseBuffer, type FlushObservation } from './base-buffer';

const redis = getRedisCache();
const LOCK_TTL_SECONDS = 1;
const BATCH_SIZE = 2;

/** A buffer whose flush is whatever the test hands in, under a 1 s lock. */
class TestBuffer extends BaseBuffer {
  constructor(onFlush: () => Promise<void>) {
    super(stubBufferDeps, { name: 'lock-test', onFlush });
    this.lockTimeout = LOCK_TTL_SECONDS;
  }

  protected getRedisListKey(): string {
    return 'lock-test:queue';
  }

  dropQueued(shouldRemove: (line: string) => boolean): Promise<void> {
    return this.removeQueued(shouldRemove);
  }

  drain(processBatch: () => Promise<number>): Promise<void> {
    return this.drainBatches(BATCH_SIZE, processBatch);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  await redis.del('lock:lock-test');
});

describe('BaseBuffer flush lock', () => {
  it('a flush that outlives the lock TTL keeps the lock until it is done', async () => {
    const ttlSamples: number[] = [];
    let concurrentResult: FlushObservation['result'] | undefined;
    const buffer = new TestBuffer(async () => {
      const otherWorker = new TestBuffer(() => Promise.resolve());
      otherWorker.flushObserver = (obs) => {
        concurrentResult = obs.result;
      };
      // Twice the TTL, sampling the lock on the way.
      for (let i = 0; i < 4; i++) {
        await sleep(LOCK_TTL_SECONDS * 500);
        ttlSamples.push(await redis.ttl('lock:lock-test'));
      }
      await otherWorker.tryFlush({ trigger: 'cron' });
    });

    await buffer.tryFlush({ trigger: 'cron' });

    expect(ttlSamples.every((ttl) => ttl > 0)).toBe(true);
    expect(concurrentResult).toBe('locked');
    expect(await redis.get('lock:lock-test')).toBeNull();
  });

  it('one instance runs one flush at a time, whatever the cron concurrency', async () => {
    let concurrentResult: FlushObservation['result'] | undefined;
    let flushes = 0;
    const buffer = new TestBuffer(async () => {
      flushes += 1;
      await sleep(200);
    });
    buffer.flushObserver = (obs) => {
      if (obs.result !== 'success') {
        concurrentResult = obs.result;
      }
    };

    await Promise.all([
      buffer.tryFlush({ trigger: 'cron' }),
      buffer.tryFlush({ trigger: 'cron' }),
    ]);

    expect(flushes).toBe(1);
    expect(concurrentResult).toBe('locked');
  });

  it('stops draining once the lock is no longer its own', async () => {
    let batches = 0;
    const processBatch = async () => {
      batches += 1;
      // Another holder took the key, as an expired lock would allow.
      await redis.set('lock:lock-test', 'someone-else');
      // Long enough for the keepalive to notice.
      await sleep(LOCK_TTL_SECONDS * 800);
      return BATCH_SIZE;
    };
    let buffer: TestBuffer;
    buffer = new TestBuffer(() => buffer.drain(processBatch));

    await buffer.tryFlush({ trigger: 'cron' });

    expect(batches).toBe(1);
    expect(await redis.get('lock:lock-test')).toBe('someone-else');
  });
});

describe('BaseBuffer.whileFlushPaused', () => {
  it('keeps every worker from flushing until it is done', async () => {
    const results: FlushObservation['result'][] = [];
    const paused = new TestBuffer(() => Promise.resolve());
    const otherWorker = new TestBuffer(() => Promise.resolve());
    for (const buffer of [paused, otherWorker]) {
      buffer.flushObserver = (obs) => results.push(obs.result);
    }

    await paused.whileFlushPaused(async () => {
      await paused.tryFlush();
      await otherWorker.tryFlush();
    });
    await paused.tryFlush();
    await otherWorker.tryFlush();

    expect(results).toEqual(['locked', 'locked', 'success', 'success']);
  });

  it('waits for a flush that is running', async () => {
    const order: string[] = [];
    const flushing = new TestBuffer(async () => {
      await sleep(300);
      order.push('flushed');
    });
    const flush = flushing.tryFlush();
    await sleep(50);

    await new TestBuffer(() => Promise.resolve()).whileFlushPaused(() => {
      order.push('paused');
      return Promise.resolve();
    });
    await flush;

    expect(order).toEqual(['flushed', 'paused']);
  });

  it('gives the lock back when the work fails', async () => {
    const buffer = new TestBuffer(() => Promise.resolve());

    await expect(
      buffer.whileFlushPaused(() => Promise.reject(new Error('failed')))
    ).rejects.toThrow('failed');

    expect(await redis.get('lock:lock-test')).toBeNull();
  });

  it('flushes what was queued when it started, over several runs', async () => {
    await redis.del('lock-test:queue');
    await redis.rpush('lock-test:queue', 'a', 'b', 'c');
    const buffer = new TestBuffer(async () => {
      await redis.ltrim('lock-test:queue', 1, -1);
      await redis.rpush('lock-test:queue', 'later');
    });

    await buffer.flushQueued();

    expect(await redis.lrange('lock-test:queue', 0, -1)).toEqual([
      'later',
      'later',
      'later',
    ]);
    await redis.del('lock-test:queue');
  });

  it('does not start the work when the lock went to someone else', async () => {
    await redis.rpush('lock-test:queue', 'a');
    const buffer = new TestBuffer(async () => {
      await redis.del('lock-test:queue');
      await redis.set('lock:lock-test', 'another-worker');
      await sleep(LOCK_TTL_SECONDS * 1000);
    });
    let hasStarted = false;

    await expect(
      buffer.whileFlushPaused(
        () => {
          hasStarted = true;
          return Promise.resolve();
        },
        { flushFirst: true }
      )
    ).rejects.toThrow();

    expect(hasStarted).toBe(false);
  });

  it('waits for async inserts only while it drains the queue', async () => {
    const config = testCoreConfig();
    config.buffers.asyncInserts = true;
    const waits: unknown[] = [];
    class AsyncBuffer extends BaseBuffer {
      constructor() {
        super(
          { ...stubBufferDeps, config },
          {
            name: 'lock-test',
            onFlush: async () => {
              waits.push(this.getClickhouseSettings().wait_for_async_insert);
              await redis.del('lock-test:queue');
            },
          }
        );
      }

      protected getRedisListKey(): string {
        return 'lock-test:queue';
      }
    }
    const buffer = new AsyncBuffer();

    await redis.rpush('lock-test:queue', 'a');
    await buffer.flushQueued();
    await buffer.tryFlush();

    expect(waits).toEqual([1, 0]);
  });

  it('reports a queue that could not be flushed', async () => {
    await redis.rpush('lock-test:queue', 'a');
    const buffer = new TestBuffer(() => Promise.reject(new Error('no insert')));

    await expect(buffer.flushQueued()).rejects.toThrow('no insert');
    await redis.del('lock-test:queue');
  });

  it('drops only the matching rows from the queue, and keeps the order', async () => {
    const buffer = new TestBuffer(() => Promise.resolve());
    const queued = Array.from({ length: 2500 }, (_, index) => `row-${index}`);
    await redis.del('lock-test:queue');
    await redis.rpush('lock-test:queue', ...queued);
    const isDropped = (line: string) => line.endsWith('7');

    await buffer.whileFlushPaused(() => buffer.dropQueued(isDropped));

    expect(await redis.lrange('lock-test:queue', 0, -1)).toEqual(
      queued.filter((line) => !isDropped(line))
    );
    await redis.del('lock-test:queue');
  });

  it('drops nothing once another worker has the lock', async () => {
    const buffer = new TestBuffer(() => Promise.resolve());
    await redis.del('lock-test:queue');
    await redis.rpush('lock-test:queue', 'a', 'b');

    await expect(
      buffer.whileFlushPaused(async () => {
        await redis.set('lock:lock-test', 'another-worker');
        await buffer.dropQueued(() => true);
      })
    ).rejects.toThrow('lock was lost');

    expect(await redis.lrange('lock-test:queue', 0, -1)).toEqual(['a', 'b']);
    expect(await redis.get('lock:lock-test')).toBe('another-worker');
    await redis.del('lock-test:queue');
  });
});
