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

const FLOOR_LIMIT = 10_000;
const RAISED_LIMIT = 25_000;

// A static cohort stored 8,000 members under a higher setting; the operator then
// lowered COHORT_MATERIALIZE_LIMIT to 5,000.
const LOWERED_LIMIT = 5_000;
const STORED_MEMBERS = 8_000;

interface SentQuery {
  query: string;
  query_params?: Record<string, unknown>;
}

// What the SQL sent to ClickHouse says: whitespace collapsed, and the LIMIT and
// OFFSET values read back from the bound parameters (undefined when absent).
function parseSent(call: SentQuery) {
  const text = call.query.replace(WHITESPACE_RUNS, ' ').trim();
  const bound = (pattern: RegExp) => {
    const name = text.match(pattern)?.[1];
    return name === undefined ? undefined : Number(call.query_params?.[name]);
  };
  return { text, limit: bound(LIMIT_PARAM), offset: bound(OFFSET_PARAM) };
}

// A fake ClickHouse holding `stored` members, p1..pN. It applies the LIMIT and
// OFFSET the query binds, as the real table would, and reports the whole count
// as `total` the way count() OVER() does. ClickHouse's JSON format returns
// UInt64 columns as strings.
function fakeMembers(stored: number) {
  const ids = Array.from({ length: stored }, (_, index) => `p${index + 1}`);
  return (call: SentQuery) => {
    const { limit, offset } = parseSent(call);
    const start = offset ?? 0;
    const end = limit === undefined ? undefined : start + limit;
    const data = ids
      .slice(start, end)
      .map((profileId) => ({ profile_id: profileId, total: String(stored) }));
    return Promise.resolve({
      json: () =>
        Promise.resolve({
          data,
          meta: [
            { name: 'profile_id', type: 'String' },
            { name: 'total', type: 'UInt64' },
          ],
          rows: data.length,
        }),
    });
  };
}

// A test config with only the cohort materialize limit set, over the fixture's
// all-unset defaults.
function configWithMaterializeLimit(limit: number | undefined): CoreConfig {
  const base = testCoreConfig();
  return { ...base, query: { ...base.query, cohortMaterializeLimit: limit } };
}

async function exportCaller(config: CoreConfig, stored = 3) {
  const chQuery = mock(fakeMembers(stored));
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
    return parseSent(call);
  };

  return { caller, chQuery, sent };
}

test('sends no LIMIT without an explicit limit, so the file is every stored member', async () => {
  const stored = RAISED_LIMIT + 1_000;
  const { caller, sent } = await exportCaller(
    configWithMaterializeLimit(RAISED_LIMIT),
    stored
  );

  const result = await caller.exportProfiles({ cohortId: 'cohort_1' });

  expect(sent().text).not.toContain('LIMIT');
  expect(sent().text).not.toContain('OFFSET');
  expect(result.profileIds).toHaveLength(stored);
  expect(result.total).toBe(stored);
});

test('still exports every stored member after COHORT_MATERIALIZE_LIMIT is lowered', async () => {
  // A static cohort is never recomputed, so it keeps what it stored under a
  // higher setting.
  const { caller, sent } = await exportCaller(
    configWithMaterializeLimit(LOWERED_LIMIT),
    STORED_MEMBERS
  );

  const result = await caller.exportProfiles({ cohortId: 'cohort_1' });

  expect(sent().text).not.toContain('LIMIT');
  expect(result.profileIds).toHaveLength(STORED_MEMBERS);
  expect(result.total).toBe(STORED_MEMBERS);
});

test('exports more than 10,000 stored members when COHORT_MATERIALIZE_LIMIT is unset', async () => {
  const stored = FLOOR_LIMIT + 2_000;
  const { caller } = await exportCaller(
    configWithMaterializeLimit(undefined),
    stored
  );

  const result = await caller.exportProfiles({ cohortId: 'cohort_1' });

  expect(result.profileIds).toHaveLength(stored);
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
    caller.exportProfiles({ cohortId: 'cohort_1', limit: FLOOR_LIMIT + 1 })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(chQuery).not.toHaveBeenCalled();
});

test('caps an explicit limit at 10,000 when COHORT_MATERIALIZE_LIMIT is lowered below it', async () => {
  const { caller, chQuery, sent } = await exportCaller(
    configWithMaterializeLimit(LOWERED_LIMIT)
  );

  await caller.exportProfiles({ cohortId: 'cohort_1', limit: FLOOR_LIMIT });
  expect(sent().limit).toBe(FLOOR_LIMIT);

  await expect(
    caller.exportProfiles({ cohortId: 'cohort_1', limit: FLOOR_LIMIT + 1 })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(chQuery).toHaveBeenCalledTimes(1);
});

test('orders by matched_at then profile_id, with LIMIT before OFFSET', async () => {
  const { caller, sent } = await exportCaller(
    configWithMaterializeLimit(undefined)
  );

  await caller.exportProfiles({
    cohortId: 'cohort_1',
    limit: 500,
    offset: 20_000,
  });

  expect(sent().text).toMatch(TIE_BROKEN_PAGING);
  expect(sent().limit).toBe(500);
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
