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

describe('a row removed while a batch is in flight', () => {
  const listKey = 'session-buffer';
  beforeEach(() => clear(listKey));

  it('finishes the batch first, so no stored chunk is shifted', async () => {
    const queued = Array.from({ length: QUEUED_ROWS }, (_, index) =>
      cases[0]!.row(index)
    );
    const { client, stored } = recordingClient(() =>
      JSON.stringify(queued[CHUNK_SIZE]).slice(0, 20)
    );
    const buffer = new SessionBuffer(bufferDepsWithCh(client, sizedConfig()));
    await enqueue(listKey, queued);
    await buffer.tryFlush();
    expect(await buffer.getInflightBatch()).not.toBeNull();

    await buffer.whileFlushPaused(() =>
      buffer.removeQueuedSessions(
        'p1',
        new Map([['session-3', new Date('2027-01-01')]])
      )
    );

    expect(await buffer.getInflightBatch()).toBeNull();
    expect(storedIds(stored).toSorted()).toEqual(
      queued.map((row) => String(row.id)).toSorted()
    );
    await clear(listKey);
  });
});
