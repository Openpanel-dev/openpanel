// Hides rows with a light delete in a real ClickHouse, then checks that the
// monthly purge takes them off disk, and only them.

import '../../../test/redis-without-worker';

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'bun:test';
import { sql } from '@openpanel/db/src/clickhouse/sql';
import { testCoreConfig } from '../../../test/config-fixture';
import { testServiceDeps, testServices } from '../../../test/service-deps';
import { chQuery } from '../../ch-query';
import type { ServiceDeps } from '../../services';
import { createProfileDeletionService } from './profile-deletion.service';

const PROJECT_PREFIX = 'profile-deletion-purge-';
const LOCK_KEY = 'lock:profile-deletion';
const TEST_TIMEOUT_MS = 120_000;
const LOCK_HELD_MS = 2000;
// Months nothing else writes to, so no merge takes the rows off disk first.
const FIRST_YEAR = 2001;
const MONTHS = ['01', '02'];
const GONE = 'person-gone';
const KEPT = 'person-kept';

let deps: ServiceDeps;
let isClustered: boolean;
let projectId: string;
let year = FIRST_YEAR;

const service = async (overrides: Partial<ServiceDeps> = {}) =>
  createProfileDeletionService(
    await testServiceDeps({ config: deps.config, ...overrides }),
    testServices()
  );

const eventsStorage = () =>
  isClustered
    ? sql`clusterAllReplicas('{cluster}', currentDatabase(), events_replicated)`
    : sql`events`;

/** Rows on disk, hidden ones included; a row on two replicas counts once. */
async function storedRows(profileId: string): Promise<number> {
  const [row] = await chQuery<{ rows: number }>(
    deps,
    sql`SELECT uniqExact(id) AS rows FROM ${eventsStorage()}
      WHERE project_id = ${sql.string(projectId)} AND profile_id = ${sql.string(profileId)}
      SETTINGS apply_deleted_mask = 0`
  );
  return Number(row?.rows ?? 0);
}

async function markedParts(): Promise<number> {
  const parts = isClustered
    ? sql`clusterAllReplicas('{cluster}', system.parts)`
    : sql`system.parts`;
  const [row] = await chQuery<{ parts: number }>(
    deps,
    sql`SELECT count() AS parts FROM ${parts}
      WHERE database = currentDatabase() AND table = ${sql.string(isClustered ? 'events_replicated' : 'events')}
        AND active AND has_lightweight_delete`
  );
  return Number(row?.parts ?? 0);
}

async function applyMutations(): Promise<number> {
  const [row] = await chQuery<{ mutations: number }>(
    deps,
    sql`SELECT count() AS mutations FROM system.mutations
      WHERE database = currentDatabase() AND position(command, 'APPLY DELETED MASK') > 0`
  );
  return Number(row?.mutations ?? 0);
}

async function seedAndHide(): Promise<void> {
  await deps.ch.insert({
    table: 'events',
    format: 'JSONEachRow',
    values: MONTHS.flatMap((month) =>
      [GONE, KEPT].map((profileId) => ({
        id: crypto.randomUUID(),
        name: 'screen_view',
        project_id: projectId,
        profile_id: profileId,
        device_id: profileId,
        session_id: `${profileId}-session`,
        created_at: `${year}-${month}-15 10:00:00`,
      }))
    ),
    clickhouse_settings: { insert_distributed_sync: 1 },
  });
  const target = isClustered
    ? "events_replicated ON CLUSTER '{cluster}'"
    : 'events';
  await deps.ch.command({
    query: `DELETE FROM ${target} WHERE project_id = {projectId:String} AND profile_id = {profileId:String}`,
    query_params: { projectId, profileId: GONE },
    clickhouse_settings: { lightweight_deletes_sync: '2' },
  });
}

beforeAll(async () => {
  const { bootstrapTestDatabases } = await import(
    '../../../../../test/bootstrap-databases'
  );
  await bootstrapTestDatabases();
  const { ch } = await import('@openpanel/db/src/clickhouse/client');
  const distributed = await ch.query({
    query: `SELECT name FROM system.tables WHERE database = currentDatabase() AND name = 'events' AND engine = 'Distributed'`,
    format: 'JSONEachRow',
  });
  isClustered = (await distributed.json()).length > 0;
  deps = await testServiceDeps({
    config: testCoreConfig({ clickhouseClustered: isClustered }),
  });
}, TEST_TIMEOUT_MS);

beforeEach(async () => {
  await deps.redis.del(LOCK_KEY);
  projectId = `${PROJECT_PREFIX}${crypto.randomUUID()}`;
  year += 1;
});

afterAll(async () => {
  const target = isClustered
    ? "events_replicated ON CLUSTER '{cluster}'"
    : 'events';
  await deps.ch.command({
    query: `DELETE FROM ${target} WHERE startsWith(project_id, '${PROJECT_PREFIX}')`,
  });
});

describe('purging deleted rows', () => {
  it(
    'takes hidden rows off disk and keeps the rest',
    async () => {
      await seedAndHide();
      expect(await storedRows(GONE)).toBe(MONTHS.length);
      expect(await markedParts()).toBeGreaterThan(0);

      await (await service()).purgeDeletedRows();

      expect(await storedRows(GONE)).toBe(0);
      expect(await storedRows(KEPT)).toBe(MONTHS.length);
      expect(await markedParts()).toBe(0);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'adds no rewrite when run again',
    async () => {
      await seedAndHide();
      await (await service()).purgeDeletedRows();
      const before = await applyMutations();

      await (await service()).purgeDeletedRows();

      expect(await applyMutations()).toBe(before);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'finishes what a run that died half-way left',
    async () => {
      await seedAndHide();
      let applied = 0;
      const dying = {
        query: deps.ch.query,
        command: (params: Parameters<typeof deps.ch.command>[0]) => {
          if (params.query.includes('APPLY DELETED MASK') && applied++ > 0) {
            return Promise.reject(new Error('worker killed'));
          }
          return deps.ch.command(params);
        },
      } as unknown as ServiceDeps['ch'];

      await expect(
        (await service({ ch: dying })).purgeDeletedRows()
      ).rejects.toThrow('worker killed');
      expect(applied).toBeGreaterThanOrEqual(2);
      expect(await storedRows(GONE)).toBeGreaterThan(0);
      expect(await deps.redis.get(LOCK_KEY)).toBeNull();

      await (await service()).purgeDeletedRows();

      expect(await storedRows(GONE)).toBe(0);
      expect(await storedRows(KEPT)).toBe(MONTHS.length);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'waits for the worker that holds the lock',
    async () => {
      await seedAndHide();
      await deps.redis.set(LOCK_KEY, 'another-worker', 'EX', 60);

      const purge = (await service()).purgeDeletedRows();
      try {
        await new Promise((resolve) => setTimeout(resolve, LOCK_HELD_MS));
        expect(await storedRows(GONE)).toBe(MONTHS.length);
        expect(await deps.redis.get(LOCK_KEY)).toBe('another-worker');
      } finally {
        await deps.redis.del(LOCK_KEY);
        await purge;
      }
      expect(await storedRows(GONE)).toBe(0);
    },
    TEST_TIMEOUT_MS
  );
});
