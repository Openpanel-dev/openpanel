// Every buffer retries a failed chunk with exactly the block it sent before,
// even while its queue grows, and never re-sends a chunk that was stored.
// ClickHouse drops a repeated block only when it is byte-identical.

import { beforeEach, describe, expect, it } from 'bun:test';
import type { Readable } from 'node:stream';
import { getRedisCache } from '@openpanel/redis';
import { bufferDepsWithCh } from '../../test/buffer-fixtures';
import { testCoreConfig } from '../../test/config-fixture';
import { AiEventBuffer } from './ai-event-buffer';
import type { BaseBuffer } from './base-buffer';
import { BotBuffer } from './bot-buffer';
import { GroupBuffer } from './group-buffer';
import { ProfileBuffer } from './profile-buffer';
import { ReplayBuffer } from './replay-buffer';
import { SessionBuffer } from './session-buffer';

const redis = getRedisCache();
const BATCH_SIZE = 40;
const CHUNK_SIZE = 10;
const QUEUED_ROWS = 35;
const ARRIVING_ROWS = 12;
const FAILING_CHUNK = 1;

async function serialize(values: unknown): Promise<string[]> {
  if (Array.isArray(values)) {
    return values.map((value) =>
      typeof value === 'string' ? value : JSON.stringify(value)
    );
  }
  const lines: string[] = [];
  for await (const line of values as Readable) {
    lines.push(String(line));
  }
  return lines;
}

/** Records every insert; fails the first one whose first row matches. */
function recordingClient(failWhenFirstRowIs: () => string | undefined) {
  const stored: string[] = [];
  const failed: string[] = [];
  let hasFailed = false;
  const client = {
    async insert(options: { values: unknown }) {
      const block = (await serialize(options.values)).join('\n');
      const failing = failWhenFirstRowIs();
      if (!hasFailed && failing && block.startsWith(failing)) {
        hasFailed = true;
        failed.push(block);
        throw Object.assign(new Error('socket hang up'), {
          code: 'ECONNRESET',
        });
      }
      stored.push(block);
    },
    query() {
      return Promise.resolve({ json: () => Promise.resolve({ data: [] }) });
    },
  };
  return { client, stored, failed };
}

interface Case {
  name: string;
  listKey: string;
  /** Bot buffers insert a batch as one block. */
  chunked: boolean;
  create: (ch: unknown) => BaseBuffer;
  row: (index: number) => Record<string, unknown>;
}

function sizedConfig() {
  const config = testCoreConfig();
  const sized = { batchSize: BATCH_SIZE, chunkSize: CHUNK_SIZE };
  config.buffers = {
    ...config.buffers,
    bot: { batchSize: BATCH_SIZE },
    aiEvent: sized,
    group: { ...config.buffers.group, ...sized },
    profile: { ...config.buffers.profile, ...sized },
    replay: sized,
    session: { ...config.buffers.session, ...sized },
  };
  return config;
}

const cases: Case[] = [
  {
    name: 'session',
    listKey: 'session-buffer',
    chunked: true,
    create: (ch) => new SessionBuffer(bufferDepsWithCh(ch, sizedConfig())),
    row: (index) => ({
      id: `session-${index}`,
      project_id: 'p1',
      created_at: '2026-12-21 16:36:57.000',
      duration: index,
      sign: 1,
      version: 1,
    }),
  },
  {
    name: 'profile',
    listKey: 'profile-buffer',
    chunked: true,
    create: (ch) => new ProfileBuffer(bufferDepsWithCh(ch, sizedConfig())),
    row: (index) => ({
      id: `profile-${index}`,
      project_id: 'p1',
      properties: { plan: 'pro', index: String(index) },
      groups: [],
      created_at: '2026-12-21 16:36:57.000',
      last_seen_at: '2026-12-21 16:36:57.000',
    }),
  },
  {
    name: 'group',
    listKey: 'group-buffer',
    chunked: true,
    create: (ch) => new GroupBuffer(bufferDepsWithCh(ch, sizedConfig())),
    row: (index) => ({ id: `group-${index}`, project_id: 'p1' }),
  },
  {
    name: 'ai-event',
    listKey: 'ai-event-buffer',
    chunked: true,
    create: (ch) => new AiEventBuffer(bufferDepsWithCh(ch, sizedConfig())),
    row: (index) => ({ id: `ai-${index}`, project_id: 'p1' }),
  },
  {
    name: 'replay',
    listKey: 'replay-buffer',
    chunked: true,
    create: (ch) => new ReplayBuffer(bufferDepsWithCh(ch, sizedConfig())),
    row: (index) => ({ session_id: `replay-${index}`, payload: 'x' }),
  },
  {
    name: 'bot',
    listKey: 'bot-events-buffer',
    chunked: false,
    create: (ch) => new BotBuffer(bufferDepsWithCh(ch, sizedConfig())),
    row: (index) => ({ id: `bot-${index}`, project_id: 'p1' }),
  },
];

async function clear(listKey: string) {
  await redis.del(listKey, `${listKey}:inflight`, `${listKey}:dead`);
}

async function enqueue(listKey: string, rows: Record<string, unknown>[]) {
  await redis.rpush(listKey, ...rows.map((row) => JSON.stringify(row)));
}

/** The id each stored row carries, so a row stored twice is counted twice. */
function storedIds(blocks: string[]): string[] {
  return blocks.flatMap((block) =>
    block.split('\n').map((line) => {
      const row = JSON.parse(line) as { id?: string; session_id?: string };
      return String(row.id ?? row.session_id);
    })
  );
}

describe.each(cases)('$name buffer retry', (testCase) => {
  beforeEach(() => clear(testCase.listKey));

  it('re-sends the failed chunk byte-identical and stores every row once', async () => {
    const queued = Array.from({ length: QUEUED_ROWS }, (_, index) =>
      testCase.row(index)
    );
    const failingIndex = testCase.chunked ? FAILING_CHUNK * CHUNK_SIZE : 0;
    const { client, stored, failed } = recordingClient(() => {
      const line = JSON.stringify(queued[failingIndex]);
      // A parsed-and-reserialized row keeps its key order but may gain fields.
      return line.slice(0, line.indexOf(','));
    });
    const buffer = testCase.create(client);
    await enqueue(testCase.listKey, queued);

    await buffer.tryFlush();
    expect(failed).toHaveLength(1);
    expect(await buffer.getInflightBatch()).not.toBeNull();

    const arriving = Array.from({ length: ARRIVING_ROWS }, (_, index) =>
      testCase.row(QUEUED_ROWS + index)
    );
    await enqueue(testCase.listKey, arriving);
    await buffer.tryFlush();
    await buffer.tryFlush();

    expect(stored).toContain(failed[0]!);
    const ids = storedIds(stored);
    const expected = [...queued, ...arriving].map((row) =>
      String(row.id ?? row.session_id)
    );
    expect(ids.toSorted()).toEqual(expected.toSorted());
    expect(await buffer.getBufferSize()).toBe(0);
    expect(await buffer.getInflightBatch()).toBeNull();
    await clear(testCase.listKey);
  });
});

const sessionRows = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => cases[0]!.row(from + index));

/** Fails the first insert whose first row is `row`. */
const failingOn = (row: Record<string, unknown>) =>
  recordingClient(() => `{"id":${JSON.stringify(row.id)},`);

describe('a row removed while a batch is in flight', () => {
  const listKey = 'session-buffer';
  beforeEach(() => clear(listKey));

  it('stores only that batch first; newer rows stay queued until removed', async () => {
    // A full batch: a drain would go on to the next one.
    const queued = sessionRows(0, BATCH_SIZE);
    const { client, stored } = failingOn(queued[CHUNK_SIZE]!);
    const buffer = new SessionBuffer(bufferDepsWithCh(client, sizedConfig()));
    await enqueue(listKey, queued);
    await buffer.tryFlush();
    const arriving = sessionRows(QUEUED_ROWS, ARRIVING_ROWS);
    await enqueue(listKey, arriving);

    await buffer.whileFlushPaused(() =>
      buffer.removeQueuedSessions(
        'p1',
        new Map([[String(arriving[0]!.id), new Date('2027-01-01')]])
      )
    );

    expect(await buffer.getInflightBatch()).toBeNull();
    expect(storedIds(stored).toSorted()).toEqual(
      queued.map((row) => String(row.id)).toSorted()
    );
    expect(await buffer.getBufferSize()).toBe(ARRIVING_ROWS - 1);
    await clear(listKey);
  });
});

describe('a batch in flight', () => {
  const listKey = 'session-buffer';
  beforeEach(() => clear(listKey));

  it('is dropped, not resumed, once something else trimmed the head', async () => {
    const queued = sessionRows(0, QUEUED_ROWS);
    const { client, stored } = failingOn(queued[CHUNK_SIZE]!);
    const buffer = new SessionBuffer(bufferDepsWithCh(client, sizedConfig()));
    await enqueue(listKey, queued);
    await buffer.tryFlush();
    // A worker of the previous release stores and trims the head its own way.
    await redis.ltrim(listKey, QUEUED_ROWS, -1);
    const next = sessionRows(QUEUED_ROWS, QUEUED_ROWS);
    await enqueue(listKey, next);
    stored.length = 0;

    await buffer.tryFlush();

    expect(storedIds(stored).toSorted()).toEqual(
      next.map((row) => String(row.id)).toSorted()
    );
    await clear(listKey);
  });

  it('is retried with the squash setting it started with', async () => {
    // A version and its cancelling row squash away, so the chunks differ.
    const queued = [
      { ...cases[0]!.row(0), version: 1 },
      { ...cases[0]!.row(0), version: 1, sign: -1 },
      { ...cases[0]!.row(0), version: 2 },
      ...sessionRows(1, QUEUED_ROWS - 3),
    ];
    const { client, stored } = failingOn(queued[CHUNK_SIZE]!);
    const unsquashed = sizedConfig();
    unsquashed.buffers.session.squash = false;
    await enqueue(listKey, queued);
    await new SessionBuffer(bufferDepsWithCh(client, unsquashed)).tryFlush();

    const restarted = new SessionBuffer(
      bufferDepsWithCh(client, sizedConfig())
    );
    await restarted.tryFlush();

    expect(storedIds(stored).toSorted()).toEqual(
      queued.map((row) => String(row.id)).toSorted()
    );
    expect(await restarted.getBufferSize()).toBe(0);
    await clear(listKey);
  });
});

describe('rows ClickHouse rejects', () => {
  const listKey = 'ai-event-buffer';
  beforeEach(() => clear(listKey));

  /** Rejects any block holding a row whose id starts with `bad-`. */
  function rejectingClient(
    onReject: () => Promise<unknown> = () => Promise.resolve()
  ) {
    const stored: string[] = [];
    const state = { isRejecting: true };
    const client = {
      async insert(options: { values: unknown }) {
        const lines = await serialize(options.values);
        const hasBadRow = lines.some((line) => line.includes('"id":"bad-'));
        if (state.isRejecting && hasBadRow) {
          await onReject();
          throw Object.assign(new Error('Cannot parse escape sequence'), {
            code: '25',
          });
        }
        stored.push(lines.join('\n'));
      },
    };
    return { client, stored, state };
  }

  it('keeps what a bisect stored when it gives up, and does not store it again', async () => {
    // More rejected rows than one chunk may set aside.
    const chunkSize = 30;
    const rows = Array.from({ length: chunkSize }, (_, index) => ({
      id: index % 2 === 0 ? `bad-${index}` : `ai-${index}`,
      project_id: 'p1',
    }));
    const config = sizedConfig();
    config.buffers.aiEvent = { batchSize: BATCH_SIZE, chunkSize };
    const { client, stored } = rejectingClient();
    const buffer = new AiEventBuffer(bufferDepsWithCh(client, config));
    await enqueue(listKey, rows);

    await buffer.tryFlush();
    const afterFirst = storedIds(stored).length;
    await buffer.tryFlush();

    expect(afterFirst).toBeGreaterThan(0);
    expect(storedIds(stored)).toHaveLength(afterFirst);
    expect(await buffer.getDeadLetterCount()).toBe(0);
    expect(await buffer.getBufferSize()).toBe(rows.length);
    await clear(listKey);
  });

  it('does not store a bisected piece again once the refusal clears', async () => {
    const chunkSize = 30;
    const rows = Array.from({ length: chunkSize }, (_, index) => ({
      id: index % 2 === 0 ? `bad-${index}` : `ai-${index}`,
      project_id: 'p1',
    }));
    const config = sizedConfig();
    config.buffers.aiEvent = { batchSize: BATCH_SIZE, chunkSize };
    const { client, stored, state } = rejectingClient();
    const buffer = new AiEventBuffer(bufferDepsWithCh(client, config));
    await enqueue(listKey, rows);
    await buffer.tryFlush();

    // The migration the rows were waiting for has landed.
    state.isRejecting = false;
    await buffer.tryFlush();

    expect(storedIds(stored).toSorted()).toEqual(
      rows.map((row) => row.id).toSorted()
    );
    await clear(listKey);
  });

  it('sets nothing aside for a flush that lost its lock', async () => {
    const rows = [
      { id: 'bad-0', project_id: 'p1' },
      { id: 'ai-1', project_id: 'p1' },
    ];
    const { client } = rejectingClient(() =>
      redis.set('lock:ai-event', 'another-worker')
    );
    const buffer = new AiEventBuffer(bufferDepsWithCh(client, sizedConfig()));
    await enqueue(listKey, rows);

    await buffer.tryFlush();

    expect(await buffer.getDeadLetterCount()).toBe(0);
    expect(await buffer.getBufferSize()).toBe(rows.length);
    await redis.del('lock:ai-event');
    await clear(listKey);
  });

  it('remembers rows an earlier run set aside when the batch is retried', async () => {
    const rows = Array.from({ length: CHUNK_SIZE * 2 }, (_, index) =>
      cases[1]!.row(index)
    );
    rows[0] = { ...rows[0], id: 'bad-0' };
    const failingChunkFirstId = rows[CHUNK_SIZE]!.id;
    let hasFailed = false;
    const client = {
      async insert(options: { values: unknown }) {
        const lines = await serialize(options.values);
        if (lines.some((line) => line.includes('"id":"bad-'))) {
          throw Object.assign(new Error('Cannot parse'), { code: '25' });
        }
        const isFailingChunk = lines[0]?.includes(`"${failingChunkFirstId}"`);
        if (isFailingChunk && !hasFailed) {
          hasFailed = true;
          throw Object.assign(new Error('socket hang up'), {
            code: 'ECONNRESET',
          });
        }
      },
      query() {
        return Promise.resolve({ json: () => Promise.resolve({ data: [] }) });
      },
    };
    const profiles = new ProfileBuffer(bufferDepsWithCh(client, sizedConfig()));
    await redis.del('profile-buffer', 'profile-cache:p1:bad-0');
    await enqueue('profile-buffer', rows);

    await profiles.tryFlush();
    await profiles.tryFlush();

    expect(hasFailed).toBe(true);
    expect(await profiles.getBufferSize()).toBe(0);
    expect(await profiles.fetchFromCache('bad-0', 'p1')).toBeNull();
    expect(
      await profiles.fetchFromCache(String(rows[1]!.id), 'p1')
    ).not.toBeNull();
    await clear('profile-buffer');
  });

  it('sets a row aside once when a run stops before marking its chunk', async () => {
    const rows = [
      { id: 'bad-0', project_id: 'p1' },
      { id: 'ai-1', project_id: 'p1' },
      { id: 'ai-2', project_id: 'p1' },
    ];
    const config = sizedConfig();
    config.buffers.aiEvent = { batchSize: BATCH_SIZE, chunkSize: 2 };
    let hasFailed = false;
    const { client } = rejectingClient();
    const failingOnce = {
      async insert(options: { values: unknown }) {
        const lines = await serialize(options.values);
        if (lines[0]?.includes('"ai-2"') && !hasFailed) {
          hasFailed = true;
          throw Object.assign(new Error('socket hang up'), {
            code: 'ECONNRESET',
          });
        }
        await client.insert({ values: lines });
      },
    };
    const buffer = new AiEventBuffer(bufferDepsWithCh(failingOnce, config));
    await enqueue(listKey, rows);
    await buffer.tryFlush();
    // As if the worker died between setting the row aside and marking chunk 0.
    await redis.hdel(`${listKey}:inflight`, 'done:0');

    await buffer.tryFlush();

    expect(hasFailed).toBe(true);
    expect(await buffer.getDeadLetterCount()).toBe(1);
    expect(await buffer.getBufferSize()).toBe(0);
    await clear(listKey);
  });

  it('forgets a rejection once a later run stores the row', async () => {
    const rows = [
      { id: 'bad-0', project_id: 'p1' },
      { id: 'ai-1', project_id: 'p1' },
      { id: 'ai-2', project_id: 'p1' },
    ];
    const config = sizedConfig();
    config.buffers.aiEvent = { batchSize: BATCH_SIZE, chunkSize: 2 };
    const { client, state } = rejectingClient();
    let failuresLeft = 2;
    const flaky = {
      async insert(options: { values: unknown }) {
        const lines = await serialize(options.values);
        if (lines[0]?.includes('"ai-2"') && failuresLeft > 0) {
          failuresLeft -= 1;
          throw Object.assign(new Error('socket hang up'), {
            code: 'ECONNRESET',
          });
        }
        await client.insert({ values: lines });
      },
    };
    const buffer = new AiEventBuffer(bufferDepsWithCh(flaky, config));
    await enqueue(listKey, rows);
    await buffer.tryFlush();
    // As if the worker died between setting the row aside and marking chunk 0.
    await redis.hdel(`${listKey}:inflight`, 'done:0');

    // The refusal clears; chunk 1 still fails, so the batch stays in flight.
    state.isRejecting = false;
    await buffer.tryFlush();

    const inflight = await buffer.getInflightBatch();
    expect(inflight?.done.has('done:0')).toBe(true);
    expect(inflight?.done.has('rejected:0')).toBe(false);
    await clear(listKey);
  });

  it('keeps a rejected row for a limited time only', async () => {
    const expired = JSON.stringify({ row: '{}', atMs: 1 });
    await redis.rpush(`${listKey}:dead`, expired);
    const { client } = rejectingClient();
    const buffer = new AiEventBuffer(bufferDepsWithCh(client, sizedConfig()));
    await enqueue(listKey, [{ id: 'bad-0', project_id: 'p1' }]);

    await buffer.tryFlush();

    const entries = await redis.lrange(`${listKey}:dead`, 0, -1);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain('bad-0');
    expect(await redis.ttl(`${listKey}:dead`)).toBeGreaterThan(0);
    await clear(listKey);
  });

  it('keeps the chunk queued when its rows cannot be set aside', async () => {
    const rows = [
      { id: 'bad-0', project_id: 'p1' },
      { id: 'ai-1', project_id: 'p1' },
    ];
    const { client } = rejectingClient();
    const buffer = new AiEventBuffer(bufferDepsWithCh(client, sizedConfig()));
    await enqueue(listKey, rows);
    await redis.set(`${listKey}:dead`, 'not a list');

    await buffer.tryFlush();

    expect(await buffer.getBufferSize()).toBe(rows.length);
    const inflight = await buffer.getInflightBatch();
    expect(inflight).not.toBeNull();
    expect([...(inflight?.done ?? [])]).not.toContain('rejected:0');
    await clear(listKey);
  });

  it('drops the dead letters an erasure names', async () => {
    const rows = [
      { id: 'bad-0', project_id: 'p1', profile_id: 'erased' },
      { id: 'bad-1', project_id: 'p1', profile_id: 'kept' },
    ];
    const { client } = rejectingClient();
    const buffer = new AiEventBuffer(bufferDepsWithCh(client, sizedConfig()));
    await enqueue(listKey, rows);
    await buffer.tryFlush();
    expect(await buffer.getDeadLetterCount()).toBe(2);

    await buffer.removeDeadLetters((row) => row.includes('"erased"'));

    const [kept] = await redis.lrange(`${listKey}:dead`, 0, -1);
    expect(await buffer.getDeadLetterCount()).toBe(1);
    expect(kept).toContain('kept');
    await clear(listKey);
  });
});
