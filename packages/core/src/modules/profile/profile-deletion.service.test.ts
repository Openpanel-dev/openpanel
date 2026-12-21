// Deletes people from a real ClickHouse, Postgres and Redis, with data that came
// in through the real buffers, and then searches every table for what is left.

import '../../../test/redis-without-worker';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  setSystemTime,
} from 'bun:test';
import {
  PERSONAL_DATA_QUERY_SETTINGS,
  type SqlFragment,
  sql,
} from '@openpanel/db/src/clickhouse/sql';
import { bufferDepsWithCh } from '../../../test/buffer-fixtures';
import { testCoreConfig } from '../../../test/config-fixture';
import {
  type CapturedLogger,
  capturingLogger,
} from '../../../test/rpc-fixtures';
import { testServiceDeps, testServices } from '../../../test/service-deps';
import type { Buffers } from '../../buffers/create-buffers';
import type { ServiceDeps } from '../../services';
import { formatClickhouseDate } from '../../shared/ch-dates';
import { createEvent } from '../event/event.service';
import { createProfileDeletionService } from './profile-deletion.service';

const ORGANIZATION_ID = 'profile-deletion-org';
const PROJECT_PREFIX = 'profile-deletion-';
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const TEST_TIMEOUT_MS = 120_000;

const GONE = 'person-gone';
const GONE_EMAIL = 'gone@example.test';
const GONE_AGAIN = 'person-gone-too';
const KEPT = 'person-kept';
const KEPT_EMAIL = 'kept@example.test';
const DEVICE = 'device-shared';

let deps: ServiceDeps;
let buffers: Buffers;
let logger: CapturedLogger;
let isClustered: boolean;
let isInsertFailing = false;
let projectId: string;
let now: Date;

const service = () => createProfileDeletionService(deps, testServices());
const ago = (ms: number) => new Date(now.getTime() - ms);

beforeAll(async () => {
  const { bootstrapTestDatabases } = await import(
    '../../../../../test/bootstrap-databases'
  );
  await bootstrapTestDatabases();
  const { ch } = await import('@openpanel/db/src/clickhouse/client');
  const { createBuffers } = await import('../../buffers/create-buffers');
  const distributed = await ch.query({
    query: `SELECT name FROM system.tables WHERE database = currentDatabase() AND name = 'events' AND engine = 'Distributed'`,
    format: 'JSONEachRow',
  });
  isClustered = (await distributed.json()).length > 0;
  const config = testCoreConfig({ clickhouseClustered: isClustered });
  buffers = createBuffers(
    bufferDepsWithCh(
      {
        query: ch.query,
        command: ch.command,
        insert: (params: Parameters<typeof ch.insert>[0]) =>
          isInsertFailing
            ? Promise.reject(new Error('insert failed'))
            : ch.insert(params),
      },
      config
    )
  );
  logger = capturingLogger();
  deps = await testServiceDeps({ buffers, config, logger });
  await deps.db.organization.upsert({
    where: { id: ORGANIZATION_ID },
    create: { id: ORGANIZATION_ID, name: 'Profile deletion' },
    update: {},
  });
}, TEST_TIMEOUT_MS);

beforeEach(async () => {
  // A test that failed leaves rows queued, and the session ids are the same in
  // every test.
  for (const pattern of ['session*', '*buffer*', 'lock:*']) {
    const keys = await deps.redis.keys(pattern);
    if (keys.length > 0) {
      await deps.redis.del(...keys);
    }
  }
  now = new Date();
  projectId = `${PROJECT_PREFIX}${crypto.randomUUID()}`;
  await deps.db.project.create({
    data: { id: projectId, name: projectId, organizationId: ORGANIZATION_ID },
  });
});

afterEach(async () => {
  setSystemTime();
  logger.lines.length = 0;
  await deps.db.project.deleteMany({ where: { id: projectId } });
});

afterAll(async () => {
  for (const table of [
    'events',
    'sessions',
    'profiles',
    'ai_events',
    'session_replay_chunks',
    'cohort_members',
    'cohort_metadata',
    'profile_aliases',
  ]) {
    await deps.ch.command({
      query: `DELETE FROM ${table}${isClustered ? "_replicated ON CLUSTER '{cluster}'" : ''} WHERE startsWith(project_id, '${PROJECT_PREFIX}')`,
    });
  }
  await deps.db.organization.deleteMany({ where: { id: ORGANIZATION_ID } });
});

interface Visit {
  sessionId: string;
  at: Date;
  profileId?: string;
  deviceId?: string;
  name?: string;
  properties?: Record<string, string>;
}

/** One event the way ingest stores it: the session, then the event. */
async function visit({
  sessionId,
  at,
  profileId = '',
  deviceId = DEVICE,
  name = 'screen_view',
  properties = {},
}: Visit) {
  const payload = {
    name,
    projectId,
    deviceId,
    sessionId,
    profileId,
    properties,
    createdAt: at,
    groups: [],
    path: '/home',
    origin: 'https://example.test',
  } as unknown as Parameters<typeof createEvent>[1];
  await buffers.session.ingest(payload);
  await createEvent(deps, payload);
}

async function identify(id: string, email: string, at: Date) {
  await buffers.profile.add({
    id,
    project_id: projectId,
    first_name: 'First',
    last_name: 'Last',
    email,
    avatar: '',
    properties: {},
    is_external: true,
    created_at: formatClickhouseDate(at),
    last_seen_at: formatClickhouseDate(at),
    groups: [],
  });
}

async function replay(sessionId: string, at: Date) {
  await buffers.replay.add({
    project_id: projectId,
    session_id: sessionId,
    chunk_index: 0,
    started_at: formatClickhouseDate(at),
    ended_at: formatClickhouseDate(at),
    events_count: 1,
    is_full_snapshot: true,
    payload: '[]',
  });
}

async function aiEvent(profileId: string, sessionId: string, at: Date) {
  await buffers.aiEvent.add({
    id: crypto.randomUUID(),
    project_id: projectId,
    type: 'generation',
    input: `question from ${profileId}`,
    profile_id: profileId,
    device_id: DEVICE,
    session_id: sessionId,
    properties: {},
    groups: [],
    created_at: formatClickhouseDate(at),
  } as unknown as Parameters<typeof buffers.aiEvent.add>[0]);
}

async function insert(table: string, row: Record<string, unknown>) {
  await deps.ch.insert({
    table,
    values: [{ project_id: projectId, ...row }],
    format: 'JSONEachRow',
  });
}

async function flush() {
  await buffers.event.flushPendingOrThrow();
  for (const buffer of [
    buffers.event,
    buffers.session,
    buffers.profile,
    buffers.replay,
    buffers.aiEvent,
  ]) {
    await buffer.tryFlush();
  }
  // An insert into a Distributed table reaches its shard a moment later.
  for (const table of isClustered ? ['events', 'sessions', 'profiles'] : []) {
    await deps.ch.command({ query: `SYSTEM FLUSH DISTRIBUTED ${table}` });
  }
}

async function select<T>(query: SqlFragment): Promise<T[]> {
  const result = await deps.ch.query({
    ...query.toStatement(),
    format: 'JSONEachRow',
  });
  return (await result.json()) as T[];
}

/** Every table that stores rows, so also what a view keeps its rows in. */
async function storageTables(): Promise<string[]> {
  const rows = await select<{ table: string }>(sql`
    SELECT table FROM system.columns
    WHERE database = currentDatabase() AND name = 'project_id'
      AND (database, table) IN (
        SELECT database, name FROM system.tables WHERE engine LIKE '%MergeTree'
      )
  `);
  return rows.map((row) => row.table);
}

/** Tables, on any replica, with a row of the project that contains the text. */
async function tablesHolding(needle: string): Promise<string[]> {
  const holding: string[] = [];
  for (const name of await storageTables()) {
    const source = isClustered
      ? sql`clusterAllReplicas('{cluster}', currentDatabase(), ${sql.identifier(name)})`
      : sql`${sql.identifier(name)}`;
    const [row] = await select<{ rows: string }>(sql`
      SELECT count() AS rows FROM ${source}
      WHERE project_id = ${sql.string(projectId)}
        AND position(formatRow('RowBinary', *), ${sql.string(needle)}) > 0
    `);
    if (Number(row?.rows) > 0) {
      holding.push(name);
    }
  }
  return holding;
}

async function eventCount(where: SqlFragment): Promise<number> {
  const [row] = await select<{ count: string }>(sql`
    SELECT count() AS count FROM events
    WHERE project_id = ${sql.string(projectId)} AND ${where}
  `);
  return Number(row?.count);
}

async function hasReplay(sessionId: string): Promise<boolean> {
  const tables = await tablesHolding(sessionId);
  return tables.some((name) => name.startsWith('session_replay_chunks'));
}

/** `sum(sign)` is negative once a cancelling row has lost its partner. */
async function sessionSigns(): Promise<Record<string, number>> {
  const rows = await select<{ id: string; signs: string }>(sql`
    SELECT id, sum(sign) AS signs FROM sessions
    WHERE project_id = ${sql.string(projectId)} GROUP BY id
  `);
  return Object.fromEntries(rows.map((row) => [row.id, Number(row.signs)]));
}

async function profileEmails(): Promise<Record<string, string>> {
  const rows = await select<{ id: string; email: string }>(sql`
    SELECT id, email FROM profiles FINAL
    WHERE project_id = ${sql.string(projectId)}
  `);
  return Object.fromEntries(rows.map((row) => [row.id, row.email]));
}

/** A read can reach a replica that has not fetched the latest rows yet. */
async function eventually(isTrue: () => Promise<boolean>): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await isTrue()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function runSecondPass() {
  setSystemTime(new Date(Date.now() + 25 * HOUR_MS));
  await service().runDue();
  setSystemTime();
}

async function skipRetryDelay(id: string) {
  await deps.db.profileDeletion.update({
    where: { id },
    data: { nextAttemptAt: null },
  });
}

async function statusOf(id: string) {
  return (await service().get(projectId, id))?.status;
}

/**
 * Two people log in on one device, each in a session of their own that starts
 * anonymous, and someone who never logs in uses it too.
 */
async function seedSharedDevice() {
  await visit({ sessionId: 'session-gone', at: ago(5 * HOUR_MS) });
  await visit({
    sessionId: 'session-gone',
    profileId: GONE,
    name: 'signup',
    at: ago(5 * HOUR_MS - MINUTE_MS),
    properties: { contact: GONE_EMAIL, plan: 'pro' },
  });
  await visit({ sessionId: 'session-anonymous', at: ago(4 * HOUR_MS) });
  await visit({ sessionId: 'session-kept', at: ago(3 * HOUR_MS) });
  await visit({
    sessionId: 'session-kept',
    profileId: KEPT,
    name: 'signup',
    at: ago(3 * HOUR_MS - MINUTE_MS),
    properties: { contact: KEPT_EMAIL, plan: 'pro' },
  });
  await identify(GONE, GONE_EMAIL, ago(5 * HOUR_MS));
  await identify(KEPT, KEPT_EMAIL, ago(3 * HOUR_MS));
  for (const [person, sessionId] of [
    [GONE, 'session-gone'],
    [KEPT, 'session-kept'],
  ] as const) {
    await replay(sessionId, ago(3 * HOUR_MS));
    await aiEvent(person, sessionId, ago(3 * HOUR_MS));
    await insert('cohort_members', {
      cohort_id: 'cohort',
      profile_id: person,
    });
    await insert('profile_aliases', {
      alias: `alias-${person}`,
      profile_id: person,
    });
    await deps.db.notification.create({
      data: {
        projectId,
        title: 'Signup',
        message: '',
        payload: {
          type: 'event',
          event: {
            profileId: person,
            deviceId: DEVICE,
            sessionId,
            createdAt: ago(3 * HOUR_MS).toISOString(),
          },
        } as never,
      },
    });
  }
  await insert('cohort_metadata', {
    cohort_id: 'cohort',
    member_count: 2,
    last_computed_at: formatClickhouseDate(now),
    sample_profiles: [GONE, KEPT],
  });
}

/** Where the deleted person can still be found, our own log included. */
async function traces() {
  const live = await buffers.session.getExistingSession({
    projectId,
    profileId: GONE,
  });
  const log = JSON.stringify(logger.lines);
  return {
    isLogged: [GONE, GONE_EMAIL, 'session-gone'].some((text) =>
      log.includes(text)
    ),
    id: await tablesHolding(GONE),
    email: await tablesHolding(GONE_EMAIL),
    session: await tablesHolding('session-gone'),
    isLive: live?.profile_id === GONE,
  };
}

const NO_TRACES = {
  isLogged: false,
  id: [],
  email: [],
  session: [],
  isLive: false,
};

async function others() {
  const notifications = await deps.db.notification.findMany({
    where: { projectId },
  });
  const values = await select<{ property_value: string }>(sql`
    SELECT DISTINCT property_value FROM event_property_values_mv
    WHERE project_id = ${sql.string(projectId)} AND name = 'signup'
      AND property_key IN ('contact', 'plan')
    ORDER BY property_value
  `);
  return {
    sessionSigns: await sessionSigns(),
    keptEvents: await eventCount(sql`session_id = 'session-kept'`),
    anonymousEvents: await eventCount(sql`session_id = 'session-anonymous'`),
    keptEmail: (await profileEmails())[KEPT],
    propertyValues: values.map((row) => row.property_value),
    notifiedPeople: notifications.map(
      ({ payload }) =>
        (payload as unknown as { event: { profileId: string } }).event.profileId
    ),
  };
}

const OTHERS_UNTOUCHED = {
  sessionSigns: { 'session-anonymous': 1, 'session-kept': 1 },
  keptEvents: 2,
  anonymousEvents: 1,
  keptEmail: KEPT_EMAIL,
  propertyValues: [KEPT_EMAIL, 'pro'],
  notifiedPeople: [KEPT],
};

describe('profile deletion', () => {
  it(
    'removes one of two people on a shared device from every table',
    async () => {
      await seedSharedDevice();
      await flush();
      expect((await tablesHolding(GONE)).length).toBeGreaterThan(6);
      expect((await tablesHolding(GONE_EMAIL)).length).toBeGreaterThan(3);

      const { id } = await service().request(projectId, GONE);
      await service().runDue();

      expect(await statusOf(id)).toBe('hidden');
      expect(await traces()).toEqual(NO_TRACES);
      expect(await others()).toEqual(OTHERS_UNTOUCHED);

      await runSecondPass();
      expect(await statusOf(id)).toBe('done');
      expect(await traces()).toEqual(NO_TRACES);
      expect(await others()).toEqual(OTHERS_UNTOUCHED);
      const row = await deps.db.profileDeletion.findUniqueOrThrow({
        where: { id },
      });
      expect(row).toMatchObject({ profileId: null, sessionIds: [] });
    },
    TEST_TIMEOUT_MS
  );

  it(
    'removes what still waits in the buffers and ends the live session',
    async () => {
      await seedSharedDevice();

      await service().request(projectId, GONE);
      await service().runDue();
      await flush();

      expect(await traces()).toEqual(NO_TRACES);
      expect(await others()).toEqual(OTHERS_UNTOUCHED);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'removes the rows ClickHouse refused that name the person',
    async () => {
      const deadLetter = (row: Record<string, unknown>) =>
        JSON.stringify({
          row: JSON.stringify({ project_id: projectId, ...row }),
          error: 'Cannot parse escape sequence',
          at: now.toISOString(),
        });
      const events = 'event_buffer:queue:dead';
      const replays = 'replay-buffer:dead';
      const gone = deadLetter({ profile_id: GONE, session_id: 'refused' });
      // An event's own id names no person.
      const kept = deadLetter({ id: GONE, profile_id: KEPT });
      await deps.redis.rpush(events, gone, kept);
      // Known to be the person's only through the refused event.
      await deps.redis.rpush(replays, deadLetter({ session_id: 'refused' }));

      await service().request(projectId, GONE);
      await service().runDue();

      expect(await deps.redis.lrange(events, 0, -1)).toEqual([kept]);
      expect(await deps.redis.llen(replays)).toBe(0);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'removes late rows a day later and keeps what a returning person sent',
    async () => {
      await seedSharedDevice();
      await flush();
      await service().request(projectId, GONE);
      await service().runDue();

      await createEvent(deps, {
        name: 'session_end',
        projectId,
        deviceId: DEVICE,
        sessionId: 'session-gone',
        profileId: GONE,
        properties: { contact: GONE_EMAIL },
        createdAt: ago(5 * HOUR_MS),
      } as unknown as Parameters<typeof createEvent>[1]);
      await flush();
      expect((await tablesHolding(GONE_EMAIL)).length).toBeGreaterThan(0);

      now = new Date(Date.now() + 2 * HOUR_MS);
      await visit({
        sessionId: 'session-returned',
        profileId: GONE,
        deviceId: 'device-new',
        at: now,
      });
      await identify(GONE, 'new@example.test', now);
      await flush();

      await runSecondPass();

      expect(await tablesHolding(GONE_EMAIL)).toEqual([]);
      expect(await tablesHolding('session-gone')).toEqual([]);
      expect(await eventCount(sql`profile_id = ${sql.string(GONE)}`)).toBe(1);
      expect(await sessionSigns()).toMatchObject({ 'session-returned': 1 });
      expect(await profileEmails()).toMatchObject({
        [GONE]: 'new@example.test',
      });
    },
    TEST_TIMEOUT_MS
  );

  it(
    'removes the bare profile a late session close wrote',
    async () => {
      await seedSharedDevice();
      await flush();
      await service().request(projectId, GONE);
      await service().runDue();
      await createEvent(deps, {
        name: 'session_end',
        projectId,
        deviceId: DEVICE,
        sessionId: 'session-gone',
        profileId: GONE,
        properties: {},
        createdAt: ago(5 * HOUR_MS),
      } as unknown as Parameters<typeof createEvent>[1]);
      await flush();
      expect(
        await eventually(async () => GONE in (await profileEmails()))
      ).toBe(true);

      await runSecondPass();

      expect(await traces()).toEqual(NO_TRACES);
      expect(await others()).toEqual(OTHERS_UNTOUCHED);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'finishes a pass that died half-way',
    async () => {
      await seedSharedDevice();
      await flush();
      const { id } = await service().request(projectId, GONE);

      const { ch } = deps;
      for (const deletesBeforeCrash of [1, 3, 6]) {
        let deletes = 0;
        const dying = new Proxy(ch, {
          get: (target, property, receiver) =>
            property === 'command'
              ? (params: Parameters<typeof ch.command>[0]) => {
                  deletes += 1;
                  return deletes > deletesBeforeCrash
                    ? Promise.reject(new Error(`died deleting ${GONE}`))
                    : ch.command(params);
                }
              : Reflect.get(target, property, receiver),
        });
        await createProfileDeletionService(
          await testServiceDeps({
            buffers,
            config: deps.config,
            ch: dying,
            logger,
          }),
          testServices()
        ).runDue();
        expect(await statusOf(id)).toBe('pending');
        await skipRetryDelay(id);
      }

      await service().runDue();

      expect(await statusOf(id)).toBe('hidden');
      expect(await traces()).toEqual(NO_TRACES);
      expect(await others()).toEqual(OTHERS_UNTOUCHED);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'deletes several people in one pass, and one who has no data',
    async () => {
      await seedSharedDevice();
      await visit({
        sessionId: 'session-two',
        profileId: GONE_AGAIN,
        deviceId: 'device-two',
        at: ago(HOUR_MS),
      });
      await flush();
      const requests = await Promise.all(
        [GONE, GONE_AGAIN, 'nobody'].map((id) =>
          service().request(projectId, id)
        )
      );

      await service().runDue();

      for (const { id } of requests) {
        expect(await statusOf(id)).toBe('hidden');
      }
      expect(await traces()).toEqual(NO_TRACES);
      expect(await tablesHolding(GONE_AGAIN)).toEqual([]);
      expect(await tablesHolding('session-two')).toEqual([]);
      expect(await others()).toEqual(OTHERS_UNTOUCHED);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'leaves a session to the person who logged in last',
    async () => {
      await visit({
        sessionId: 'session-handover',
        profileId: GONE,
        at: ago(HOUR_MS),
      });
      await visit({
        sessionId: 'session-handover',
        profileId: KEPT,
        at: ago(HOUR_MS - MINUTE_MS),
      });
      await flush();

      await service().request(projectId, GONE);
      await service().runDue();
      expect(await sessionSigns()).toEqual({ 'session-handover': 1 });
      expect(await eventCount(sql`profile_id = ${sql.string(GONE)}`)).toBe(0);

      await runSecondPass();
      expect(await tablesHolding(GONE)).toEqual([]);
      expect(await sessionSigns()).toEqual({ 'session-handover': 1 });
      expect(await eventCount(sql`profile_id = ${sql.string(KEPT)}`)).toBe(1);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'keeps session counts whole while the person goes on browsing',
    async () => {
      await seedSharedDevice();
      const browse = async (at: Date) =>
        visit({
          sessionId: 'session-live',
          profileId: GONE,
          deviceId: 'device-live',
          at,
        });
      await browse(ago(MINUTE_MS));
      await flush();
      const { id } = await service().request(projectId, GONE);

      let isDeleting = true;
      const browsing = (async () => {
        while (isDeleting) {
          await browse(new Date());
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      })();
      try {
        await service().runDue();
      } finally {
        isDeleting = false;
        await browsing;
      }
      await flush();
      expect(await statusOf(id)).toBe('hidden');

      await runSecondPass();

      const { requestedAt } = await deps.db.profileDeletion.findUniqueOrThrow({
        where: { id },
      });
      const cutoff = sql.string(formatClickhouseDate(requestedAt));
      expect(
        await eventCount(
          sql`profile_id = ${sql.string(GONE)} AND created_at < toDateTime64(${cutoff}, 3)`
        )
      ).toBe(0);
      expect(
        await eventCount(sql`profile_id = ${sql.string(GONE)}`)
      ).toBeGreaterThan(0);
      expect(await sessionSigns()).toEqual({
        ...OTHERS_UNTOUCHED.sessionSigns,
        'session-live': 1,
      });
    },
    TEST_TIMEOUT_MS
  );

  it(
    'leaves a session to someone who logged in after a pass failed',
    async () => {
      const at = ago(HOUR_MS);
      await visit({ sessionId: 'session-handover', profileId: GONE, at });
      await flush();
      const { id } = await service().request(projectId, GONE);
      const command = mock(() => Promise.reject(new Error('died')));
      await createProfileDeletionService(
        await testServiceDeps({
          buffers,
          config: deps.config,
          logger,
          ch: {
            query: deps.ch.query,
            command,
          } as unknown as ServiceDeps['ch'],
        }),
        testServices()
      ).runDue();
      const saved = await deps.db.profileDeletion.findUniqueOrThrow({
        where: { id },
      });
      expect(command).toHaveBeenCalled();
      expect(saved).toMatchObject({
        status: 'pending',
        sessionIds: ['session-handover'],
      });

      await insert('sessions', {
        id: 'session-handover',
        device_id: DEVICE,
        profile_id: KEPT,
        created_at: formatClickhouseDate(at),
        ended_at: formatClickhouseDate(now),
        sign: 1,
        version: 2,
      });
      await replay('session-handover', at);
      await flush();
      const isHandedOver = async () => {
        const [row] = await select<{ owner: string }>(sql`
          SELECT argMax(profile_id, version) AS owner FROM sessions
          WHERE project_id = ${sql.string(projectId)}
        `);
        return row?.owner === KEPT && (await hasReplay('session-handover'));
      };
      expect(await eventually(isHandedOver)).toBe(true);
      await skipRetryDelay(id);
      await service().runDue();

      expect(await statusOf(id)).toBe('hidden');
      expect(await tablesHolding(KEPT)).not.toEqual([]);
      expect(await hasReplay('session-handover')).toBe(true);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'does not call a person deleted while their rows cannot leave a queue',
    async () => {
      await seedSharedDevice();
      const { id } = await service().request(projectId, GONE);

      isInsertFailing = true;
      try {
        await service().runDue();
      } finally {
        isInsertFailing = false;
      }
      expect(await statusOf(id)).toBe('pending');

      await skipRetryDelay(id);
      await service().runDue();
      expect(await statusOf(id)).toBe('hidden');
      expect(await traces()).toEqual(NO_TRACES);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'finds rows ClickHouse accepted but has not stored yet',
    async () => {
      const { id } = await service().request(projectId, GONE);
      await deps.ch.insert({
        table: 'ai_events',
        values: [
          {
            id: crypto.randomUUID(),
            project_id: projectId,
            profile_id: GONE,
            created_at: formatClickhouseDate(ago(HOUR_MS)),
          },
        ],
        format: 'JSONEachRow',
        clickhouse_settings: {
          async_insert: 1,
          wait_for_async_insert: 0,
          async_insert_use_adaptive_busy_timeout: 0,
          async_insert_busy_timeout_max_ms: 2000,
        },
      });

      const { config } = deps;
      await createProfileDeletionService(
        await testServiceDeps({
          buffers,
          logger,
          config: {
            ...config,
            buffers: { ...config.buffers, asyncInserts: true },
          },
        }),
        testServices()
      ).runDue();
      await new Promise((resolve) => setTimeout(resolve, 2500));

      expect(await statusOf(id)).toBe('hidden');
      expect(await tablesHolding(GONE)).toEqual([]);
      expect(
        logger.lines.filter(
          ({ message }) => message === 'Profile deletion started a delete'
        )
      ).toHaveLength(1);
    },
    TEST_TIMEOUT_MS
  );

  it('keeps the request when ClickHouse has none of the tables', async () => {
    const { id } = await service().request(projectId, GONE);
    const config = testCoreConfig({ clickhouseClustered: isClustered });
    const query = (params: { query: string }) =>
      params.query.includes('system.tables')
        ? Promise.resolve({ json: async () => ({ data: [], meta: [] }) })
        : deps.ch.query(params);
    await createProfileDeletionService(
      await testServiceDeps({
        buffers,
        config,
        logger,
        ch: { query } as unknown as ServiceDeps['ch'],
      }),
      testServices()
    ).runDue();

    expect(await statusOf(id)).toBe('pending');
  });

  it('moves the cut-off of a request that waits when it is repeated', async () => {
    const first = await service().request(projectId, GONE);
    setSystemTime(new Date(Date.now() + HOUR_MS));
    const second = await service().request(projectId, GONE);

    expect(second.id).toBe(first.id);
    expect(second.requestedAt.getTime()).toBeGreaterThanOrEqual(
      first.requestedAt.getTime() + HOUR_MS
    );
    expect(await service().get('another-project', first.id)).toBeNull();
  });

  it(
    'finds the open request of a person until it is done',
    async () => {
      const { id } = await service().request(projectId, GONE);
      expect(await service().findOpen(projectId, GONE)).toMatchObject({
        id,
        status: 'pending',
      });
      expect(await service().findOpen(projectId, KEPT)).toBeNull();

      await service().runDue();
      expect(await service().findOpen(projectId, GONE)).toMatchObject({
        id,
        status: 'hidden',
      });

      await runSecondPass();
      expect(await service().findOpen(projectId, GONE)).toBeNull();
    },
    TEST_TIMEOUT_MS
  );

  it(
    'shows a pending request over a hidden one with a later cut-off',
    async () => {
      const now = Date.now();
      await deps.db.profileDeletion.create({
        data: {
          projectId,
          profileId: GONE,
          status: 'hidden',
          requestedAt: new Date(now),
          hiddenAt: new Date(now),
        },
      });
      const pending = await deps.db.profileDeletion.create({
        data: {
          projectId,
          profileId: GONE,
          requestedAt: new Date(now - HOUR_MS),
        },
      });

      expect(await service().findOpen(projectId, GONE)).toMatchObject({
        id: pending.id,
        status: 'pending',
      });
    },
    TEST_TIMEOUT_MS
  );

  it('answers first requests that arrive together with one request', async () => {
    const askedAt = new Date();
    const answers = await Promise.all(
      Array.from({ length: 10 }, () => service().request(projectId, GONE))
    );

    expect(new Set(answers.map((answer) => answer.id)).size).toBe(1);
    const stored = await deps.db.profileDeletion.findMany({
      where: { projectId },
    });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.requestedAt.getTime()).toBeGreaterThanOrEqual(
      askedAt.getTime()
    );
  });

  it(
    'keeps a replay that started after its owner was deleted',
    async () => {
      await service().request(projectId, KEPT);
      const startedAt = new Date(Date.now() + HOUR_MS);
      // Written without the row that cancels the first version, or ClickHouse
      // could merge that version away before the deletion looks for it.
      for (const [index, profileId] of [GONE, KEPT].entries()) {
        await insert('sessions', {
          id: 'session-handover',
          device_id: DEVICE,
          profile_id: profileId,
          created_at: formatClickhouseDate(startedAt),
          ended_at: formatClickhouseDate(startedAt),
          sign: 1,
          version: index + 1,
        });
      }
      await replay('session-handover', startedAt);
      await flush();
      setSystemTime(new Date(startedAt.getTime() + HOUR_MS));
      await service().request(projectId, GONE);

      await service().runDue();

      expect(await hasReplay('session-handover')).toBe(true);
      expect(await sessionSigns()).toEqual({ 'session-handover': 2 });
    },
    TEST_TIMEOUT_MS
  );

  it(
    'goes on with other projects when a request is moved while it is picked',
    async () => {
      const other = `${PROJECT_PREFIX}${crypto.randomUUID()}`;
      await deps.db.project.create({
        data: { id: other, name: other, organizationId: ORGANIZATION_ID },
      });
      const moved = await service().request(projectId, GONE);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const { id } = await service().request(other, GONE);
      const { profileDeletion } = deps.db;
      let isMoved = false;
      const moving = new Proxy(profileDeletion, {
        get: (target, property, receiver) =>
          property === 'findMany'
            ? async (args: Parameters<typeof profileDeletion.findMany>[0]) => {
                if (!isMoved) {
                  isMoved = true;
                  await profileDeletion.update({
                    where: { id: moved.id },
                    data: { requestedAt: new Date(Date.now() + MINUTE_MS) },
                  });
                }
                return profileDeletion.findMany(args);
              }
            : Reflect.get(target, property, receiver),
      });
      const db = new Proxy(deps.db, {
        get: (target, property, receiver) =>
          property === 'profileDeletion'
            ? moving
            : Reflect.get(target, property, receiver),
      });

      await createProfileDeletionService(
        await testServiceDeps({ buffers, config: deps.config, logger, db }),
        testServices()
      ).runDue();

      const done = await service().get(other, id);
      await deps.db.project.delete({ where: { id: other } });
      expect(isMoved).toBe(true);
      expect(await statusOf(moved.id)).toBe('pending');
      expect(done?.status).toBe('hidden');
    },
    TEST_TIMEOUT_MS
  );

  it(
    'splits ids that grow when they are escaped',
    async () => {
      const requestedAt = ago(HOUR_MS);
      await deps.db.profileDeletion.createMany({
        data: Array.from({ length: 16 }, (_, index) => ({
          projectId,
          profileId: `${"'".repeat(1900)}${index}`,
          requestedAt,
        })),
      });

      await service().runDue();

      const hidden = await deps.db.profileDeletion.count({
        where: { projectId, status: 'hidden' },
      });
      expect(hidden).toBe(16);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'waits a day between the passes when the first one comes late',
    async () => {
      const { id } = await service().request(projectId, GONE);
      const firstRun = Date.now() + 30 * HOUR_MS;
      const runAt = async (time: number) => {
        setSystemTime(new Date(time));
        await service().runDue();
        return statusOf(id);
      };

      expect(await runAt(firstRun)).toBe('hidden');
      expect(await runAt(firstRun + 23 * HOUR_MS)).toBe('hidden');
      expect(await runAt(firstRun + 25 * HOUR_MS)).toBe('done');
    },
    TEST_TIMEOUT_MS
  );

  it(
    'marks its queries as personal data and lets long reads finish',
    async () => {
      await seedSharedDevice();
      await flush();
      const { id } = await service().request(projectId, GONE);
      const { ch } = deps;
      const queries: Parameters<typeof ch.query>[0][] = [];
      const deletes: Parameters<typeof ch.command>[0][] = [];
      await createProfileDeletionService(
        await testServiceDeps({
          buffers,
          config: deps.config,
          logger,
          ch: {
            query: (params: Parameters<typeof ch.query>[0]) => {
              queries.push(params);
              return ch.query(params);
            },
            command: (params: Parameters<typeof ch.command>[0]) => {
              deletes.push(params);
              return ch.command(params);
            },
          } as unknown as ServiceDeps['ch'],
        }),
        testServices()
      ).runDue();
      expect(await statusOf(id)).toBe('hidden');

      const reads = queries.filter(({ query }) => !query.includes('system.'));
      for (const read of [
        'id AS session_id',
        'argMax(profile_id, version)',
        'DISTINCT profile_id',
        'AS hash',
        '1 AS found',
      ]) {
        expect(reads.some(({ query }) => query.includes(read))).toBe(true);
      }
      expect(deletes.length).toBeGreaterThan(0);
      for (const { clickhouse_settings } of [...reads, ...deletes]) {
        expect(clickhouse_settings).toMatchObject(PERSONAL_DATA_QUERY_SETTINGS);
      }
      for (const { clickhouse_settings } of reads) {
        expect(clickhouse_settings).toMatchObject({
          send_progress_in_http_headers: 1,
          http_headers_progress_interval_ms: '10000',
        });
        expect(clickhouse_settings?.max_execution_time).toBeGreaterThan(0);
        expect(clickhouse_settings?.max_execution_time).toBeLessThanOrEqual(
          600
        );
      }
    },
    TEST_TIMEOUT_MS
  );

  it('never moves the cut-off of a waiting request back', async () => {
    const newer = await service().request(projectId, GONE);
    setSystemTime(new Date(Date.now() - HOUR_MS));
    const older = await service().request(projectId, GONE);

    expect(older).toEqual(newer);
  });

  it(
    'does another pass for a request whose cut-off moved during the first',
    async () => {
      const { id } = await service().request(projectId, GONE);
      const movedTo = new Date(Date.now() + 1);
      let passes = 0;
      const query = async (params: Parameters<typeof deps.ch.query>[0]) => {
        if (params.query.includes('system.tables')) {
          passes += 1;
          await deps.db.profileDeletion.update({
            where: { id },
            data: { requestedAt: movedTo },
          });
        }
        return deps.ch.query(params);
      };
      await new Promise((resolve) => setTimeout(resolve, 10));
      await createProfileDeletionService(
        await testServiceDeps({
          buffers,
          config: deps.config,
          logger,
          ch: {
            query,
            command: deps.ch.command,
          } as unknown as ServiceDeps['ch'],
        }),
        testServices()
      ).runDue();

      expect(passes).toBe(2);
      expect(await statusOf(id)).toBe('hidden');
    },
    TEST_TIMEOUT_MS
  );

  it(
    'leaves anonymous events of a session id that a backend shares',
    async () => {
      for (const profileId of ['', GONE, KEPT]) {
        await createEvent(deps, {
          name: 'server_event',
          projectId,
          deviceId: 'device-backend',
          sessionId: 'session-backend',
          profileId,
          properties: {},
          createdAt: ago(HOUR_MS),
        } as unknown as Parameters<typeof createEvent>[1]);
      }
      await flush();
      const { id } = await service().request(projectId, GONE);

      await service().runDue();
      await runSecondPass();

      expect(await statusOf(id)).toBe('done');
      expect(await tablesHolding(GONE)).toEqual([]);
      expect(await eventCount(sql`session_id = 'session-backend'`)).toBe(2);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'empties a queue longer than one batch in one run',
    async () => {
      const requestedAt = ago(HOUR_MS);
      await deps.db.profileDeletion.createMany({
        data: Array.from({ length: 101 }, (_, index) => ({
          projectId,
          profileId: `nobody-${index}`,
          requestedAt,
        })),
      });

      await service().runDue();

      const hidden = await deps.db.profileDeletion.count({
        where: { projectId, status: 'hidden' },
      });
      expect(hidden).toBe(101);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'postpones a batch that fails and does newer requests before it',
    async () => {
      const failing = {
        query: () => Promise.reject(new Error(`cannot read ${GONE}`)),
      } as unknown as ServiceDeps['ch'];
      const { id } = await service().request(projectId, GONE);
      await createProfileDeletionService(
        await testServiceDeps({
          buffers,
          config: deps.config,
          ch: failing,
          logger,
        }),
        testServices()
      ).runDue();

      const postponed = await deps.db.profileDeletion.findUniqueOrThrow({
        where: { id },
      });
      expect(postponed).toMatchObject({ status: 'pending', attempts: 1 });
      const delay = Number(postponed.nextAttemptAt) - Date.now();
      expect(delay).toBeGreaterThan(4 * HOUR_MS);
      expect(delay).toBeLessThan(6 * HOUR_MS);
      expect(JSON.stringify(logger.lines)).not.toContain(GONE);

      const newer = await service().request(projectId, GONE_AGAIN);
      await service().runDue();
      expect(await statusOf(newer.id)).toBe('hidden');
      expect(await statusOf(id)).toBe('pending');

      setSystemTime(new Date(Date.now() + 6 * HOUR_MS));
      await service().runDue();
      setSystemTime();
      expect(
        await deps.db.profileDeletion.findUniqueOrThrow({ where: { id } })
      ).toMatchObject({ status: 'hidden', attempts: 0, nextAttemptAt: null });
    },
    TEST_TIMEOUT_MS
  );
});
