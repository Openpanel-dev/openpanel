// The two deletion routes through `app.handle()`, with client auth stubbed.

import { beforeEach, expect, mock, test } from 'bun:test';
import { stubAppDeps } from '../../../test/http-fixtures';
import type {
  ClientAuthOptions,
  ClientAuthResult,
} from '../../http/client-auth';

const ORGANIZATION_ID = 'org-1';
const PROJECT_ID = 'proj-1';
const PROFILE_ID = 'person@example.test';
const REQUEST_ID = '0193e7a2-0000-7000-8000-000000000000';
const DELETION = {
  id: REQUEST_ID,
  status: 'pending',
  requestedAt: new Date('2026-12-15T10:00:00.000Z'),
  hiddenAt: null,
  completedAt: null,
};

const authenticateClient = mock(
  (_deps: unknown, _headers: Headers, _options: ClientAuthOptions) =>
    Promise.resolve({
      ok: true,
      client: {
        id: 'client-1',
        projectId: null,
        organizationId: ORGANIZATION_ID,
        type: 'root',
        secretVerified: true,
      },
    } as ClientAuthResult)
);
mock.module('../../http/client-auth', () => ({ authenticateClient }));

const requestDeletion = mock(() => Promise.resolve(DELETION));
const getDeletion = mock(
  (_projectId: string, id: string): Promise<typeof DELETION | null> =>
    Promise.resolve(id === REQUEST_ID ? DELETION : null)
);
const services = await import('../../services');
mock.module('../../services', () => ({
  ...services,
  createServices: () => ({
    project: {
      getProjectForOrganization: (id: string, organizationId: string) =>
        Promise.resolve(
          id === PROJECT_ID && organizationId === ORGANIZATION_ID
            ? { id }
            : null
        ),
    },
    profileDeletion: { request: requestDeletion, get: getDeletion },
  }),
}));

const { profileDeletionRoutes } = await import('./profile-deletion.routes');

const call = (method: string, path: string) =>
  profileDeletionRoutes(stubAppDeps().deps).handle(
    new Request(`http://localhost${path}`, { method })
  );

beforeEach(() => {
  requestDeletion.mockClear();
  authenticateClient.mockClear();
});

test('DELETE accepts the request and answers without the profile id', async () => {
  const response = await call(
    'DELETE',
    `/manage/projects/${PROJECT_ID}/profiles/${encodeURIComponent(PROFILE_ID)}`
  );

  expect(response.status).toBe(202);
  expect(requestDeletion.mock.calls).toEqual([
    [PROJECT_ID, PROFILE_ID],
  ] as never);
  const body = await response.text();
  expect(JSON.parse(body).data).toMatchObject({
    id: REQUEST_ID,
    status: 'pending',
  });
  expect(body).not.toContain(PROFILE_ID);
});

test('only a root client may ask', async () => {
  await call('DELETE', `/manage/projects/${PROJECT_ID}/profiles/u1`);
  await call(
    'GET',
    `/manage/projects/${PROJECT_ID}/profile-deletions/${REQUEST_ID}`
  );

  expect(
    authenticateClient.mock.calls.map(([, , options]) => options.allow)
  ).toEqual([['root'], ['root']]);
});

test('a project of another organization is not found', async () => {
  const response = await call('DELETE', '/manage/projects/other/profiles/u1');

  expect(response.status).toBe(404);
  expect(requestDeletion).not.toHaveBeenCalled();
});

test('GET returns the status, or 404 for a request that does not exist', async () => {
  const found = await call(
    'GET',
    `/manage/projects/${PROJECT_ID}/profile-deletions/${REQUEST_ID}`
  );
  const missing = await call(
    'GET',
    `/manage/projects/${PROJECT_ID}/profile-deletions/0193e7a2-0000-7000-8000-000000000001`
  );

  expect(found.status).toBe(200);
  expect(await found.json()).toMatchObject({ data: { status: 'pending' } });
  expect(missing.status).toBe(404);
});

test('an id the request table cannot index is refused', async () => {
  const path = `/manage/projects/${PROJECT_ID}/profiles/`;
  const longest = await call('DELETE', `${path}${'a'.repeat(2000)}`);
  const tooManyBytes = await call(
    'DELETE',
    `${path}${encodeURIComponent('€'.repeat(700))}`
  );

  expect(longest.status).toBe(202);
  expect(tooManyBytes.status).toBeGreaterThanOrEqual(400);
  expect(requestDeletion).toHaveBeenCalledTimes(1);
});
