// Exercise the event router with an in-memory project and session.

import { expect, mock, test } from 'bun:test';
import {
  servicesWithProjectAccess,
  stubHttpCtx,
} from '../../../test/rpc-fixtures';
import { makeTrpcContext } from '../../rpc/base';
import type { CookieOptions } from '../../shared/cookie';
import { getDatesFromRange } from '../report/src/chart-dates';
import { eventRouter } from './event.rpc';

const COOKIE_OPTIONS: CookieOptions = {
  domain: '.openpanel.dev',
  secure: true,
  sameSite: 'lax',
  httpOnly: true,
  path: '/',
};

const EMPTY_SESSION = { session: null, user: null, userId: null };
const PROJECT = { projectId: 'proj_1' };
const REF = { id: 'evt_1', projectId: 'proj_1' };
const WINDOW = { projectId: 'proj_1', range: '7d', interval: 'day' } as const;

async function anonCaller() {
  const { ctx } = stubHttpCtx({}, EMPTY_SESSION);
  const trpcCtx = await makeTrpcContext(ctx, new Headers(), {
    cookieOptions: COOKIE_OPTIONS,
  });
  return eventRouter.createCaller(trpcCtx);
}

/**
 * A signed-in member. `protectedProcedure` authenticates and authorizes
 * before the input parser runs, so reaching a zod rejection needs both.
 */
async function memberCaller() {
  const { ctx } = stubHttpCtx({ services: servicesWithProjectAccess() });
  const trpcCtx = await makeTrpcContext(ctx, new Headers(), {
    cookieOptions: COOKIE_OPTIONS,
  });
  return eventRouter.createCaller(trpcCtx);
}

const UNAUTHORIZED = { code: 'UNAUTHORIZED' };

test('every query rejects an unauthenticated caller before touching a database', async () => {
  const caller = await anonCaller();
  await expect(caller.byId(REF)).rejects.toMatchObject(UNAUTHORIZED);
  await expect(caller.details(REF)).rejects.toMatchObject(UNAUTHORIZED);
  await expect(caller.events(PROJECT)).rejects.toMatchObject(UNAUTHORIZED);
  await expect(caller.conversionNames(PROJECT)).rejects.toMatchObject(
    UNAUTHORIZED
  );
  await expect(caller.conversions(PROJECT)).rejects.toMatchObject(UNAUTHORIZED);
  await expect(caller.pages(WINDOW)).rejects.toMatchObject(UNAUTHORIZED);
  await expect(caller.pagesTimeseries(WINDOW)).rejects.toMatchObject(
    UNAUTHORIZED
  );
  await expect(
    caller.previousPages({ ...WINDOW, pages: [] })
  ).rejects.toMatchObject(UNAUTHORIZED);
  await expect(
    caller.pageTimeseries({ ...WINDOW, origin: 'https://a.io', path: '/' })
  ).rejects.toMatchObject(UNAUTHORIZED);
  await expect(caller.origin(PROJECT)).rejects.toMatchObject(UNAUTHORIZED);
});

// Letting anonymous callers in on the mere existence of a ShareOverview row
// was a bug.
test('bots rejects an unauthenticated caller (ADR-011: no anonymous share branch)', async () => {
  const caller = await anonCaller();
  await expect(caller.bots(PROJECT)).rejects.toMatchObject(UNAUTHORIZED);
});

test('updateEventMeta rejects an unauthenticated caller before touching Postgres', async () => {
  const caller = await anonCaller();
  await expect(
    caller.updateEventMeta({ ...PROJECT, name: 'signup', conversion: true })
  ).rejects.toMatchObject(UNAUTHORIZED);
});

test('events rejects a malformed filter at the input boundary', async () => {
  const caller = await memberCaller();
  await expect(
    caller.events({ ...PROJECT, filters: [{ bogus: true }] as never })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('page reports keep the selected dates through input parsing', async () => {
  const services = servicesWithProjectAccess();
  const getTopPagesPage = mock(async () => ({
    data: [],
    meta: { count: 0, take: 1000 },
  }));
  const getPageTimeseries = mock(async () => []);
  const getTopPages = mock(async () => []);
  const { ctx } = stubHttpCtx({ services });
  Object.assign(ctx.db, {
    project: {
      findUniqueOrThrow: async () => ({
        organization: { id: 'org', timezone: 'UTC' },
      }),
    },
  });
  Object.assign(services, {
    pages: { getTopPagesPage, getPageTimeseries, getTopPages },
  });
  const caller = eventRouter.createCaller(
    await makeTrpcContext(ctx, new Headers(), {
      cookieOptions: COOKIE_OPTIONS,
    })
  );
  const input = {
    ...WINDOW,
    range: 'custom',
    startDate: '2026-02-09',
    endDate: '2026-02-10',
  } as const;
  const page = { origin: 'https://example.test', path: '/plans' };

  await caller.pages({ ...input, take: 1000 });
  await caller.pagesTimeseries(input);
  await caller.pageTimeseries({ ...input, ...page });
  await caller.previousPages({ ...input, pages: [page] });

  const dates = expect.objectContaining({
    startDate: '2026-02-09 00:00:00',
    endDate: '2026-02-10 23:59:59',
  });
  expect(getTopPagesPage).toHaveBeenCalledWith(dates);
  expect(getPageTimeseries).toHaveBeenCalledTimes(2);
  expect(getPageTimeseries).toHaveBeenNthCalledWith(1, dates);
  expect(getPageTimeseries).toHaveBeenNthCalledWith(2, dates);
  expect(getTopPages).toHaveBeenCalledWith(
    expect.objectContaining({
      startDate: '2026-02-07 00:00:00',
      endDate: '2026-02-08 23:59:59',
    })
  );

  await caller.pages(WINDOW);
  expect(getTopPagesPage).toHaveBeenLastCalledWith(
    expect.objectContaining(getDatesFromRange(WINDOW.range, 'UTC'))
  );
});
