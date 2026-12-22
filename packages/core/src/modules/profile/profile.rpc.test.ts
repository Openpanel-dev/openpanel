// No database: the access boundary, and what a stored row serializes to.

import { expect, test } from 'bun:test';
import {
  capturingLogger,
  servicesWithProjectAccess,
  stubHttpCtx,
} from '../../../test/rpc-fixtures';
import { makeTrpcContext } from '../../rpc/base';
import { createTrpcFetchHandler } from '../../rpc/handler';
import type { CookieOptions } from '../../shared/cookie';
import { profileRouter } from './profile.rpc';
import { adjustProfileProperty } from './profile.service';

const COOKIE_OPTIONS: CookieOptions = {
  domain: '.openpanel.dev',
  secure: true,
  sameSite: 'lax',
  httpOnly: true,
  path: '/',
};

const EMPTY_SESSION = { session: null, user: null, userId: null };
const REF = { profileId: 'prof_1', projectId: 'proj_1' };

async function anonCaller() {
  const { ctx } = stubHttpCtx({}, EMPTY_SESSION);
  const trpcCtx = await makeTrpcContext(ctx, new Headers(), {
    cookieOptions: COOKIE_OPTIONS,
  });
  return profileRouter.createCaller(trpcCtx);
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
  return profileRouter.createCaller(trpcCtx);
}

const UNAUTHORIZED = { code: 'UNAUTHORIZED' };

test('every procedure rejects an unauthenticated caller before touching a database', async () => {
  const caller = await anonCaller();
  await expect(caller.byId(REF)).rejects.toMatchObject(UNAUTHORIZED);
  await expect(caller.metrics(REF)).rejects.toMatchObject(UNAUTHORIZED);
  await expect(caller.activity(REF)).rejects.toMatchObject(UNAUTHORIZED);
  await expect(caller.mostEvents(REF)).rejects.toMatchObject(UNAUTHORIZED);
  await expect(caller.popularRoutes(REF)).rejects.toMatchObject(UNAUTHORIZED);
  await expect(
    caller.properties({ projectId: 'proj_1' })
  ).rejects.toMatchObject(UNAUTHORIZED);
  await expect(caller.list({ projectId: 'proj_1' })).rejects.toMatchObject(
    UNAUTHORIZED
  );
  await expect(
    caller.powerUsers({ projectId: 'proj_1' })
  ).rejects.toMatchObject(UNAUTHORIZED);
  await expect(
    caller.values({ projectId: 'proj_1', property: 'email' })
  ).rejects.toMatchObject(UNAUTHORIZED);
});

test('list rejects a malformed filter at the input boundary', async () => {
  const caller = await memberCaller();
  await expect(
    caller.list({ projectId: 'proj_1', filters: [{ bogus: true }] as never })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

// ClickHouse hands rows back through JSON.parse, which keeps `__proto__` as an
// own key, so the stored row is built the same way.
const STORED_PROFILE_WITH_RESERVED_KEYS = JSON.parse(`{
  "id": "prof_1",
  "project_id": "proj_1",
  "first_name": "",
  "last_name": "",
  "email": "",
  "avatar": "",
  "is_external": true,
  "created_at": "2026-12-21 16:36:00.000",
  "last_seen_at": "2026-12-21 16:36:00.000",
  "groups": [],
  "properties": {
    "plan": "pro",
    "constructor": "{\\"prototype\\":{\\"x\\":\\"y\\"}}",
    "prototype": "x",
    "__proto__": "x",
    "nested.constructor.value": "x",
    "nested.kept": "x"
  }
}`);

test('a stored profile with keys that cannot be serialized still answers byId over HTTP', async () => {
  const { ctx } = stubHttpCtx({ services: servicesWithProjectAccess() });
  Object.assign(ctx.buffers, {
    profile: {
      fetchFromCache: () => Promise.resolve(STORED_PROFILE_WITH_RESERVED_KEYS),
    },
  });
  const handle = createTrpcFetchHandler({
    router: profileRouter,
    logger: capturingLogger(),
    endpoint: '/trpc',
    cookieOptions: COOKIE_OPTIONS,
  });
  const input = encodeURIComponent(JSON.stringify({ json: REF }));

  const response = await handle(
    new Request(`https://api.openpanel.dev/trpc/byId?input=${input}`),
    ctx
  );

  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: { data: { json: { properties: unknown } } };
  };
  expect(body.result.data.json.properties).toEqual({
    plan: 'pro',
    nested: { kept: 'x' },
  });
});

test('adjusting a reserved property path is refused before the profile is read', async () => {
  const { ctx } = stubHttpCtx();

  const result = await adjustProfileProperty(ctx, 'proj_1', {
    profileId: 'prof_1',
    property: 'a.__proto__.b',
    delta: 1,
  });

  expect(result).toEqual({ status: 'reserved-property' });
});
