// Project creation: one write client for the SDKs and one read client for MCP,
// whose token is the only thing the caller ever sees of it.

import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { testCoreConfig } from '../../../test/config-fixture';

interface CreateArgs {
  data: Record<string, unknown>;
}

const clientCreate = mock(async ({ data }: CreateArgs) => ({
  id: `client_${String(data.type)}`,
  ...data,
}));
// The caller's membership in an existing organization; null when there is none.
let existingMember: { id: string; projectScope: 'all' | 'selected' } | null =
  null;
const memberProjectCreate = mock(async ({ data }: CreateArgs) => data);
const dbMock = {
  organization: {
    create: mock(async ({ data }: CreateArgs) => ({ ...data })),
    findUniqueOrThrow: mock(async () => ({ id: 'org_existing' })),
  },
  member: {
    create: mock(async () => ({})),
    findFirst: mock(async ({ where }: { where: { projectScope: string } }) =>
      existingMember?.projectScope === where.projectScope
        ? existingMember
        : null
    ),
  },
  memberProject: { create: memberProjectCreate },
  project: { create: mock(async ({ data }: CreateArgs) => ({ ...data })) },
  client: { create: clientCreate },
  // Both Prisma forms: the array of operations the organization uses, and
  // the callback the project and its clients run in.
  $transaction: mock(
    (operations: Promise<unknown>[] | ((tx: unknown) => Promise<unknown>)) =>
      typeof operations === 'function'
        ? operations(dbMock)
        : Promise.all(operations)
  ),
};
const deps = {
  db: dbMock,
  config: testCoreConfig(),
} as unknown as import('../../services').ServiceDeps;

const realSlugId = { ...(await import('../../slug-id')) };
mock.module('../../slug-id', () => ({
  ...realSlugId,
  getId: mock(async (_deps: unknown, _table: string, name: string) =>
    name.toLowerCase().replace(/\s+/g, '-')
  ),
}));
const realUserService = { ...(await import('../user/user.service')) };
mock.module('../user/user.service', () => ({
  ...realUserService,
  getUserById: mock(async () => ({ email: 'ada@example.com' })),
}));

afterAll(() => {
  mock.module('../../slug-id', () => realSlugId);
  mock.module('../user/user.service', () => realUserService);
});

let createOnboardingProject: typeof import('./onboarding.service').createOnboardingProject;

beforeAll(async () => {
  ({ createOnboardingProject } = await import('./onboarding.service'));
});

test('creates a write client for events and a read client whose token works for MCP', async () => {
  const result = await createOnboardingProject(
    deps,
    {
      organization: 'Acme',
      project: 'Acme site',
      domain: 'https://acme.com',
      cors: [],
      website: true,
      app: false,
      backend: false,
    },
    'user_1'
  );

  expect(clientCreate).toHaveBeenCalledTimes(2);
  const created = clientCreate.mock.calls.map(([call]) => call.data);
  expect(created.map((data) => data.type)).toEqual(['write', 'read']);
  expect(created.map((data) => data.name)).toEqual([
    'Acme site Client',
    'Acme site MCP client',
  ]);
  expect(created.every((data) => data.projectId === 'acme-site')).toBe(true);

  expect(result.type).toBe('write');
  expect(result.secret).toMatch(/^sec_[0-9a-f]{20}$/);
  const decoded = Buffer.from(result.mcpToken, 'base64').toString();
  expect(decoded).toMatch(/^client_read:sec_[0-9a-f]{20}$/);
  // Its own secret, never the write client's.
  expect(decoded.endsWith(result.secret)).toBe(false);
});

test('stores the first touch on a new organization with the referrer resolved', async () => {
  dbMock.organization.create.mockClear();
  await createOnboardingProject(
    deps,
    {
      organization: 'Beta',
      project: 'Beta site',
      domain: 'https://beta.com',
      cors: [],
      website: true,
      app: false,
      backend: false,
      attribution: {
        referrer: 'https://www.reddit.com/r/selfhosted/comments/abc/',
        landingPage: '/compare/mixpanel',
        utmCampaign: 'launch',
        firstSeenAt: '2026-11-01T10:00:00.000Z',
      },
    },
    'user_1'
  );

  const [call] = dbMock.organization.create.mock.calls;
  expect(call?.[0].data.attribution).toEqual({
    referrer: 'https://www.reddit.com/r/selfhosted/comments/abc/',
    referrerName: 'Reddit',
    referrerType: 'social',
    landingPage: '/compare/mixpanel',
    utmSource: null,
    utmMedium: null,
    utmCampaign: 'launch',
    utmContent: null,
    utmTerm: null,
    firstSeenAt: '2026-11-01T10:00:00.000Z',
  });
});

test('resolves the referrer from utm_source and drops an empty first touch', async () => {
  const { toStoredAttribution } = await import('./onboarding.service');
  expect(toStoredAttribution({ utmSource: 'twitter' })?.referrerName).toBe(
    'Twitter'
  );
  expect(toStoredAttribution({})).toBeUndefined();
  expect(toStoredAttribution(undefined)).toBeUndefined();
});

// An admin limited to selected projects was locked out of what they created.
test('adds the project to a selected-scope creator in an existing organization', async () => {
  existingMember = { id: 'member_1', projectScope: 'selected' };
  memberProjectCreate.mockClear();

  await createOnboardingProject(
    deps,
    {
      organizationId: 'org_existing',
      project: 'Gamma site',
      domain: 'https://gamma.com',
      cors: [],
      website: true,
      app: false,
      backend: false,
    },
    'user_1'
  );

  expect(memberProjectCreate.mock.calls.map(([call]) => call.data)).toEqual([
    { memberId: 'member_1', projectId: 'gamma-site' },
  ]);
  existingMember = null;
});
