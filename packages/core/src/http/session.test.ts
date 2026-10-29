import { expect, test } from 'bun:test';
import { testCoreConfig } from '../../test/config-fixture';
import { stubAppDeps } from '../../test/http-fixtures';
import { type AppDeps, createCtx } from '../context';
import {
  AUTH_SESSION_COOKIE,
  type Auth,
} from '../modules/auth/src/better-auth';
import { resolveSession } from './session';

const USER = { id: 'user_1', email: 'carl@openpanel.dev' };
const NO_DATABASE = {};

function ctxWithAuth({
  auth,
  db = NO_DATABASE,
  demoUserId,
}: {
  auth: unknown;
  db?: unknown;
  demoUserId?: string;
}) {
  const { deps, logger } = stubAppDeps();
  return createCtx(
    {
      ...deps,
      config: testCoreConfig({ demoUserId }),
      auth: auth as Auth,
      db: db as AppDeps['db'],
    },
    { requestId: 'req-1', logger }
  );
}

function request(cookieHeader?: string) {
  return {
    headers: new Headers(cookieHeader ? { cookie: cookieHeader } : {}),
    setCookie: () => undefined,
  };
}

const unexpectedGetSession = {
  api: {
    getSession: () => Promise.reject(new Error('getSession not expected')),
  },
};

test('no cookie resolves to nobody signed in without asking better-auth', async () => {
  const ctx = ctxWithAuth({ auth: unexpectedGetSession });

  expect(await resolveSession(ctx, request())).toBeNull();
});

test('a legacy session cookie alone resolves to nobody signed in', async () => {
  const ctx = ctxWithAuth({ auth: unexpectedGetSession });

  expect(await resolveSession(ctx, request('session=legacy-token'))).toBeNull();
});

test("better-auth's cookie resolves the session", async () => {
  const session = { id: 'sess_ba', token: 'ba-token', userId: USER.id };
  const auth = {
    api: {
      getSession: () =>
        Promise.resolve({
          headers: new Headers(),
          response: {
            session,
            user: { ...USER, name: '', emailVerified: false },
          },
        }),
    },
  };
  const ctx = ctxWithAuth({ auth });

  const resolved = await resolveSession(
    ctx,
    request(`${AUTH_SESSION_COOKIE}=ba-token.sig`)
  );

  expect(resolved?.userId).toBe(USER.id);
  expect(resolved?.session?.id).toBe('sess_ba');
});

test('a failing session lookup propagates instead of signing the user out', async () => {
  const auth = {
    api: {
      getSession: () =>
        Promise.reject(new Error("Can't reach database server")),
    },
  };
  const ctx = ctxWithAuth({ auth });

  await expect(
    resolveSession(ctx, request(`${AUTH_SESSION_COOKIE}=ba-token.sig`))
  ).rejects.toThrow("Can't reach database server");
});

test('the demo user wins over any cookie', async () => {
  const db = {
    user: { findUniqueOrThrow: () => Promise.resolve({ ...USER, id: 'demo' }) },
  };
  const ctx = ctxWithAuth({
    auth: unexpectedGetSession,
    db,
    demoUserId: 'demo',
  });

  const resolved = await resolveSession(
    ctx,
    request(`${AUTH_SESSION_COOKIE}=x.y`)
  );

  expect(resolved?.userId).toBe('demo');
});
