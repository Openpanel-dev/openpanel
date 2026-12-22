// exportProfiles runs through the real router and the real getCohortMembers.
// Only the Postgres lookup, the access ladder and the ClickHouse client are
// fakes, so the assertions read the SQL that would be sent. There is no
// mock.module here: it has no per-file scope under bare `bun test`.

import { expect, mock, test } from 'bun:test';
import { testCoreConfig } from '../../../test/config-fixture';
import { stubHttpCtx } from '../../../test/rpc-fixtures';
import type { CoreConfig } from '../../config';
import { makeTrpcContext } from '../../rpc/base';
import type { CookieOptions } from '../../shared/cookie';
import { cohortRouter } from './cohort.rpc';

const COOKIE_OPTIONS: CookieOptions = {
  domain: '.openpanel.dev',
  secure: true,
  sameSite: 'lax',
  httpOnly: true,
  path: '/',
};

const WHITESPACE_RUNS = /\s+/g;
const LIMIT_PARAM = /LIMIT \{(p\d+):UInt64\}/;
const OFFSET_PARAM = /OFFSET \{(p\d+):UInt64\}/;
const TIE_BROKEN_PAGING =
  /ORDER BY matched_at DESC, profile_id ASC LIMIT \{p\d+:UInt64\} OFFSET \{p\d+:UInt64\}/;

const DEFAULT_LIMIT = 10_000;
const RAISED_LIMIT = 25_000;

interface SentQuery {
  query: string;
  query_params?: Record<string, unknown>;
}

// ClickHouse's JSON format returns UInt64 columns as strings.
const MEMBER_ROWS = [
  { profile_id: 'p1', total: '3' },
  { profile_id: 'p2', total: '3' },
  { profile_id: 'p3', total: '3' },
];

// A test config with only the cohort materialize limit set, over the fixture's
// all-unset defaults.
function configWithMaterializeLimit(limit: number | undefined): CoreConfig {
  const base = testCoreConfig();
  return { ...base, query: { ...base.query, cohortMaterializeLimit: limit } };
}

async function exportCaller(config: CoreConfig) {
  const chQuery = mock((_args: SentQuery) =>
    Promise.resolve({
      json: () =>
        Promise.resolve({
          data: MEMBER_ROWS,
          meta: [
            { name: 'profile_id', type: 'String' },
            { name: 'total', type: 'UInt64' },
          ],
          rows: MEMBER_ROWS.length,
        }),
    })
  );
  const { ctx } = stubHttpCtx({
    config,
    db: {
      cohort: {
        findUnique: () =>
          Promise.resolve({
            id: 'cohort_1',
            projectId: 'proj_1',
            name: 'Power users',
          }),
      },
    },
    ch: { query: chQuery },
    services: {
      auth: { requireProjectAccess: () => Promise.resolve({ level: 'read' }) },
    },
  } as unknown as Parameters<typeof stubHttpCtx>[0]);
  const caller = cohortRouter.createCaller(
    await makeTrpcContext(ctx, new Headers(), {
      cookieOptions: COOKIE_OPTIONS,
    })
  );

  // The first statement sent, with whitespace collapsed and the LIMIT and
  // OFFSET values read back from the bound parameters.
  const sent = () => {
    const call = chQuery.mock.calls[0]?.[0];
    if (!call) {
      throw new Error('no ClickHouse query was sent');
    }
    const text = call.query.replace(WHITESPACE_RUNS, ' ').trim();
    const bound = (pattern: RegExp) => {
      const name = text.match(pattern)?.[1];
      return name === undefined
        ? undefined
        : Number(call.query_params?.[name]);
    };
    return {
      text,
      limit: bound(LIMIT_PARAM),
      offset: bound(OFFSET_PARAM),
    };
  };

  return { caller, chQuery, sent };
}

test('defaults to COHORT_MATERIALIZE_LIMIT, so one call returns the whole cohort', async () => {
  const { caller, sent } = await exportCaller(
    configWithMaterializeLimit(RAISED_LIMIT)
  );

  await caller.exportProfiles({ cohortId: 'cohort_1' });

  expect(sent().limit).toBe(RAISED_LIMIT);
  expect(sent().text).not.toContain('OFFSET');
});

test('defaults to 10,000 when COHORT_MATERIALIZE_LIMIT is unset', async () => {
  const { caller, sent } = await exportCaller(
    configWithMaterializeLimit(undefined)
  );

  await caller.exportProfiles({ cohortId: 'cohort_1' });

  expect(sent().limit).toBe(DEFAULT_LIMIT);
});

test('accepts an explicit limit up to COHORT_MATERIALIZE_LIMIT', async () => {
  const { caller, sent } = await exportCaller(
    configWithMaterializeLimit(RAISED_LIMIT)
  );

  await caller.exportProfiles({ cohortId: 'cohort_1', limit: RAISED_LIMIT });

  expect(sent().limit).toBe(RAISED_LIMIT);
});

test('passes a smaller explicit limit through', async () => {
  const { caller, sent } = await exportCaller(
    configWithMaterializeLimit(RAISED_LIMIT)
  );

  await caller.exportProfiles({ cohortId: 'cohort_1', limit: 500 });

  expect(sent().limit).toBe(500);
});

test('rejects a limit above COHORT_MATERIALIZE_LIMIT and sends no query', async () => {
  const { caller, chQuery } = await exportCaller(
    configWithMaterializeLimit(RAISED_LIMIT)
  );

  await expect(
    caller.exportProfiles({ cohortId: 'cohort_1', limit: RAISED_LIMIT + 1 })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(chQuery).not.toHaveBeenCalled();
});

test('rejects a limit above 10,000 when COHORT_MATERIALIZE_LIMIT is unset', async () => {
  const { caller, chQuery } = await exportCaller(
    configWithMaterializeLimit(undefined)
  );

  await expect(
    caller.exportProfiles({ cohortId: 'cohort_1', limit: DEFAULT_LIMIT + 1 })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(chQuery).not.toHaveBeenCalled();
});

test('orders by matched_at then profile_id, with LIMIT before OFFSET', async () => {
  const { caller, sent } = await exportCaller(
    configWithMaterializeLimit(undefined)
  );

  await caller.exportProfiles({ cohortId: 'cohort_1', offset: 20_000 });

  expect(sent().text).toMatch(TIE_BROKEN_PAGING);
  expect(sent().limit).toBe(DEFAULT_LIMIT);
  expect(sent().offset).toBe(20_000);
});

test('returns the profile ids, a numeric total and the cohort name', async () => {
  const { caller } = await exportCaller(configWithMaterializeLimit(undefined));

  const result = await caller.exportProfiles({ cohortId: 'cohort_1' });

  expect(result).toEqual({
    profileIds: ['p1', 'p2', 'p3'],
    total: 3,
    cohortName: 'Power users',
  });
});
