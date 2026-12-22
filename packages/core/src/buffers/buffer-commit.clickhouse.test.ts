// A flush retried after a partial failure must write every row exactly once,
// and one row ClickHouse rejects must not stall the queue. Runs the real
// EventBuffer against a copy of `events` with block deduplication on, as the
// replicated tables in production have it.

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ClickHouseSettings } from '@clickhouse/client';
import { getRedisCache } from '@openpanel/redis';
import { bufferDepsWithCh } from '../../test/buffer-fixtures';
import { testCoreConfig } from '../../test/config-fixture';
import type { EventBuffer as EventBufferType } from './event-buffer';

const PROBE_TABLE = 'events_buffer_commit_probe';
const QUEUE_KEY = 'event_buffer:queue';
const PROJECT_ID = 'buffer-commit-probe';
/** Production's replicated tables keep this many block hashes. */
const DEDUPLICATION_WINDOW = 10_000;
const INCIDENT_BATCH_SIZE = 50_000;
const INCIDENT_CHUNK_SIZE = 10_000;
const RPUSH_SLICE = 5000;
const MAX_FLUSHES_TO_DRAIN = 20;
const SUITE_TIMEOUT_MS = 120_000;

type Ch = typeof import('@openpanel/db/src/clickhouse/client').ch;
let ch: Ch;
let EventBuffer: typeof EventBufferType;
const redis = getRedisCache();

beforeAll(async () => {
  ({ ch } = await import('@openpanel/db/src/clickhouse/client'));
  ({ EventBuffer } = await import('./event-buffer'));
  const { bootstrapTestDatabases } = await import(
    '../../../../test/bootstrap-databases'
  );
  await bootstrapTestDatabases();
  await ch.command({ query: `DROP TABLE IF EXISTS ${PROBE_TABLE}` });
  await ch.command({ query: `CREATE TABLE ${PROBE_TABLE} AS events` });
  await ch.command({
    query: `ALTER TABLE ${PROBE_TABLE} MODIFY SETTING non_replicated_deduplication_window = ${DEDUPLICATION_WINDOW}`,
  });
}, SUITE_TIMEOUT_MS);

afterAll(async () => {
  await ch.command({ query: `DROP TABLE IF EXISTS ${PROBE_TABLE}` });
  await clearQueue();
});

beforeEach(async () => {
  await ch.command({ query: `TRUNCATE TABLE ${PROBE_TABLE}` });
  await clearQueue();
});

async function clearQueue() {
  const keys = await redis.keys(`${QUEUE_KEY}*`);
  if (keys.length > 0) {
    await redis.del(...keys);
  }
}

interface QueuedRow {
  id: string;
  line: string;
}

const VALID_CREATED_AT = '2026-12-21 16:36:57.000';
/**
 * ClickHouse refuses the whole insert over it (code 41, a row data error).
 * A lone surrogate no longer works here: inserts now accept bad escapes.
 */
const UNPARSEABLE_CREATED_AT = 'not-a-date';

function eventRow(index: number, createdAt = VALID_CREATED_AT): QueuedRow {
  const id = randomUUID();
  const line = JSON.stringify({
    id,
    name: 'probe_event',
    project_id: PROJECT_ID,
    profile_id: `profile-${index}`,
    device_id: `device-${index}`,
    session_id: `session-${index}`,
    created_at: createdAt,
  });
  return { id, line };
}

async function enqueue(count: number, poisonAt: number[] = []) {
  const rows = Array.from({ length: count }, (_, index) =>
    poisonAt.includes(index)
      ? eventRow(index, UNPARSEABLE_CREATED_AT)
      : eventRow(index)
  );
  for (let start = 0; start < rows.length; start += RPUSH_SLICE) {
    await redis.rpush(
      QUEUE_KEY,
      ...rows.slice(start, start + RPUSH_SLICE).map((row) => row.line)
    );
  }
  return rows;
}

async function collectLines(values: unknown): Promise<string[]> {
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

interface InsertOptions {
  table: string;
  values: unknown;
  format: string;
  clickhouse_settings?: ClickHouseSettings;
}

type Fault = (lines: string[]) => 'fail-before' | 'fail-after' | undefined;

/** The real client, pointed at the probe table, with faults injected by content. */
function probeClient(fault: Fault = () => undefined) {
  return {
    async insert(options: InsertOptions) {
      const lines = await collectLines(options.values);
      const injected = fault(lines);
      if (injected === 'fail-before') {
        throw Object.assign(new Error('socket hang up'), {
          code: 'ECONNRESET',
        });
      }
      await ch.insert({
        table: PROBE_TABLE,
        values: Readable.from(lines),
        format: 'JSONEachRow',
        clickhouse_settings: options.clickhouse_settings,
      });
      if (injected === 'fail-after') {
        throw Object.assign(new Error('socket hang up'), {
          code: 'ECONNRESET',
        });
      }
    },
  };
}

function incidentBuffer(fault?: Fault) {
  const config = testCoreConfig();
  config.buffers.event = {
    ...config.buffers.event,
    batchSize: INCIDENT_BATCH_SIZE,
    chunkSize: INCIDENT_CHUNK_SIZE,
  };
  return new EventBuffer(bufferDepsWithCh(probeClient(fault), config));
}

async function storedCopies() {
  const result = await ch.query({
    query: `SELECT count() AS rows, uniqExact(id) AS ids FROM ${PROBE_TABLE} WHERE project_id = {projectId:String}`,
    query_params: { projectId: PROJECT_ID },
    format: 'JSONEachRow',
  });
  const [row] = await result.json<{ rows: string; ids: string }>();
  return { rows: Number(row?.rows), ids: Number(row?.ids) };
}

async function drain(buffer: EventBufferType) {
  for (let flush = 0; flush < MAX_FLUSHES_TO_DRAIN; flush++) {
    if ((await buffer.getBufferSize()) === 0) {
      return;
    }
    await buffer.tryFlush();
  }
}

const deadLetters = () => redis.lrange(`${QUEUE_KEY}:dead`, 0, -1);

/** Every row but the poisoned ones, once each. */
function onceEach(rows: QueuedRow[], poisoned: number) {
  const expected = rows.length - poisoned;
  return { rows: expected, ids: expected };
}

describe('buffer commit against ClickHouse', () => {
  it(
    'quarantines a bad row at 720 while the queue grows over 10 flushes',
    async () => {
      const buffer = incidentBuffer();
      const rows = await enqueue(INCIDENT_CHUNK_SIZE + 720, [720]);
      for (let run = 0; run < 10; run++) {
        await buffer.tryFlush();
        rows.push(...(await enqueue(4000)));
      }
      await drain(buffer);

      expect(await storedCopies()).toEqual(onceEach(rows, 1));
      expect(await buffer.getBufferSize()).toBe(0);
      const dead = await deadLetters();
      expect(dead).toHaveLength(1);
      expect(dead[0]).toContain(rows[720]!.id);
    },
    SUITE_TIMEOUT_MS
  );

  it(
    'quarantines bad rows anywhere in a 50k batch and writes the rest once',
    async () => {
      const poisonAt = [0, 9999, 10_000, 31_337, 49_999];
      const buffer = incidentBuffer();
      const rows = await enqueue(INCIDENT_BATCH_SIZE, poisonAt);

      await drain(buffer);

      expect(await storedCopies()).toEqual(onceEach(rows, poisonAt.length));
      expect(await buffer.getBufferSize()).toBe(0);
      const dead = await deadLetters();
      expect(dead).toHaveLength(poisonAt.length);
      for (const index of poisonAt) {
        expect(dead.some((entry) => entry.includes(rows[index]!.id))).toBe(
          true
        );
      }
    },
    SUITE_TIMEOUT_MS
  );

  it(
    'retries an infrastructure failure on chunk 2 of 5 without duplicates or dead letters',
    async () => {
      const rows = await enqueue(45_000);
      const failingChunkFirstLine = rows[2 * INCIDENT_CHUNK_SIZE]!.line;
      let failuresLeft = 3;
      const buffer = incidentBuffer((lines) => {
        if (lines[0] === failingChunkFirstLine && failuresLeft > 0) {
          failuresLeft -= 1;
          return 'fail-before';
        }
        return undefined;
      });

      for (let run = 0; run < 4; run++) {
        await buffer.tryFlush();
        rows.push(...(await enqueue(3000)));
      }
      await drain(buffer);

      expect(await storedCopies()).toEqual(onceEach(rows, 0));
      expect(await deadLetters()).toEqual([]);
    },
    SUITE_TIMEOUT_MS
  );

  it(
    'writes nothing new when the worker dies between an insert and its done mark',
    async () => {
      const rows = await enqueue(25_000);
      const crashedChunkFirstLine = rows[INCIDENT_CHUNK_SIZE]!.line;
      let hasCrashed = false;
      const buffer = incidentBuffer((lines) => {
        if (lines[0] === crashedChunkFirstLine && !hasCrashed) {
          hasCrashed = true;
          return 'fail-after';
        }
        return undefined;
      });

      await buffer.tryFlush();
      rows.push(...(await enqueue(7000)));
      await drain(buffer);

      expect(hasCrashed).toBe(true);
      expect(await storedCopies()).toEqual(onceEach(rows, 0));
    },
    SUITE_TIMEOUT_MS
  );

  it(
    'stalls rather than quarantines when every row is rejected',
    async () => {
      const poisonAt = Array.from({ length: 200 }, (_, index) => index);
      const buffer = incidentBuffer();
      await enqueue(200, poisonAt);

      await buffer.tryFlush();

      expect(await deadLetters()).toEqual([]);
      expect(await buffer.getBufferSize()).toBe(200);
      expect((await storedCopies()).rows).toBe(0);
    },
    SUITE_TIMEOUT_MS
  );
});
