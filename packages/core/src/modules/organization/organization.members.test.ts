// Invites and memberships run through better-auth's organization plugin; these
// drive our service functions against the real plugin and the test database.

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { testCoreConfig } from '../../../test/config-fixture';
import { testServiceDeps } from '../../../test/service-deps';
import type { ServiceDeps } from '../../services';
import { INVITE_HEADER } from '../auth/auth.constants';

const sentEmails: { template: string; to: string; url: string }[] = [];
mock.module('../../clients/email', () => ({
  sendEmail: (
    template: string,
    options: { to: string; data: { url: string } }
  ) => {
    sentEmails.push({ template, to: options.to, url: options.data.url });
    return Promise.resolve();
  },
}));

let service: typeof import('./organization.service');
let authModule: typeof import('../auth/src/better-auth');

const PREFIX = 'org-members-test';
const BOOTSTRAP_TIMEOUT_MS = 30_000;
const DASHBOARD_URL = 'http://dashboard.test';
const ORG_ID = `${PREFIX}-org`;
const PROJECT_A = `${PREFIX}-project-a`;
const PROJECT_B = `${PREFIX}-project-b`;
const PASSWORD = 'correct horse battery';
const OWNER = {
  id: `${PREFIX}-owner`,
  email: `${PREFIX}-owner@openpanel.test`,
};
const ADMIN = {
  id: `${PREFIX}-admin`,
  email: `${PREFIX}-admin@openpanel.test`,
};
const EXISTING = {
  id: `${PREFIX}-existing`,
  email: `${PREFIX}-existing@openpanel.test`,
  emailVerified: true,
};
const UNVERIFIED = {
  id: `${PREFIX}-unverified`,
  email: `${PREFIX}-unverified@openpanel.test`,
};
const LATE = { id: `${PREFIX}-late`, email: `${PREFIX}-late@openpanel.test` };
const STRANGER = {
  id: `${PREFIX}-stranger`,
  email: `${PREFIX}-stranger@openpanel.test`,
};

let deps: ServiceDeps;
let auth: import('../auth/src/better-auth').Auth;
let ownerHeaders: Headers;
let adminHeaders: Headers;
let ipCounter = 0;

type AuthConfig = ServiceDeps['config']['auth'];

function authWith(overrides: Partial<AuthConfig> = {}) {
  const config = testCoreConfig({ dashboardUrl: DASHBOARD_URL });
  return authModule.createAuth({
    db: deps.db,
    logger: deps.logger,
    redis: deps.redis,
    config: {
      ...config,
      auth: {
        ...config.auth,
        secret: 'test-auth-secret-at-least-32-characters',
        trustedOrigins: [DASHBOARD_URL],
        ...overrides,
      },
    },
  });
}

function post(
  path: string,
  body: unknown,
  headers: Record<string, string>,
  instance = auth
) {
  ipCounter += 1;
  return instance.handler(
    new Request(`http://api.test${authModule.AUTH_BASE_PATH}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: DASHBOARD_URL,
        [authModule.TRUSTED_IP_HEADER]: `10.1.0.${ipCounter}`,
        ...headers,
      },
      body: JSON.stringify(body),
    })
  );
}

/** The cookie a browser would send back after this sign-in. */
async function signIn(email: string): Promise<Headers> {
  const response = await post(
    '/sign-in/email',
    { email, password: PASSWORD },
    {}
  );
  if (response.status !== 200) {
    throw new Error(`Sign-in as ${email} failed: ${response.status}`);
  }
  const cookie = response.headers
    .getSetCookie()
    .map((header) => header.slice(0, header.indexOf(';')))
    .join('; ');
  return new Headers({ cookie });
}

function invite(email: string, overrides: Partial<InviteInput> = {}) {
  return service.inviteUserToOrganization(deps, {
    organizationId: ORG_ID,
    email,
    role: 'member',
    projectScope: 'selected',
    access: [
      { projectId: PROJECT_A, level: 'read' },
      { projectId: PROJECT_B, level: 'write' },
    ],
    invitedById: OWNER.id,
    headers: ownerHeaders,
    ...overrides,
  });
}
type InviteInput = Parameters<typeof service.inviteUserToOrganization>[1];

function membership(userId: string) {
  return deps.db.member.findFirst({
    where: { organizationId: ORG_ID, userId },
    select: {
      id: true,
      role: true,
      projectScope: true,
      invitedById: true,
      projects: {
        select: { projectId: true, level: true },
        orderBy: { projectId: 'asc' },
      },
    },
  });
}

async function cleanUp() {
  await deps.db.organization.deleteMany({ where: { id: ORG_ID } });
  await deps.db.user.deleteMany({
    where: { email: { startsWith: `${PREFIX}-` } },
  });
}

beforeAll(async () => {
  const { bootstrapTestDatabases } = await import(
    '../../../../../test/bootstrap-databases'
  );
  await bootstrapTestDatabases();
  service = await import('./organization.service');
  authModule = await import('../auth/src/better-auth');
  const { hashPassword } = await import('../auth/src/password');
  deps = await testServiceDeps();
  auth = authWith();
  deps = await testServiceDeps({ auth });
  await cleanUp();

  const hash = await hashPassword(PASSWORD);
  for (const user of [OWNER, ADMIN, EXISTING, UNVERIFIED, LATE, STRANGER]) {
    await deps.db.user.create({
      data: {
        ...user,
        name: 'Test',
        accounts: {
          create: {
            provider: 'credential',
            accountId: user.id,
            password: hash,
          },
        },
      },
    });
  }
  await deps.db.organization.create({
    data: {
      id: ORG_ID,
      name: 'Members test',
      slug: ORG_ID,
      createdByUserId: OWNER.id,
      projects: {
        create: [
          { id: PROJECT_A, name: 'A' },
          { id: PROJECT_B, name: 'B' },
        ],
      },
      members: {
        create: [
          { userId: OWNER.id, role: 'owner' },
          { userId: ADMIN.id, role: 'admin' },
        ],
      },
    },
  });
  ownerHeaders = await signIn(OWNER.email);
  adminHeaders = await signIn(ADMIN.email);
}, BOOTSTRAP_TIMEOUT_MS);

afterAll(cleanUp);

describe('inviting an address with no account', () => {
  const email = `${PREFIX}-new@openpanel.test`;
  let inviteId: string;

  test('stores the invite with its project grants and emails the link', async () => {
    const result = await invite(email);

    expect(result.type).toBe('is_invited');
    inviteId = result.type === 'is_invited' ? result.invite.id : '';
    expect(
      await deps.db.invite.findUniqueOrThrow({ where: { id: inviteId } })
    ).toMatchObject({
      email,
      role: 'member',
      status: 'pending',
      createdById: OWNER.id,
      projectScope: 'selected',
      projectAccess: [
        { projectId: PROJECT_A, level: 'read' },
        { projectId: PROJECT_B, level: 'write' },
      ],
    });
    expect(sentEmails.at(-1)).toEqual({
      template: 'invite',
      to: email,
      url: `${DASHBOARD_URL}/onboarding?inviteId=${inviteId}`,
    });
  });

  test('refuses a second invite to the same address', async () => {
    await expect(invite(email)).rejects.toThrow(/already invited/i);
  });

  test('signing up under another address does not use it', async () => {
    const other = `${PREFIX}-other@openpanel.test`;
    const response = await post(
      '/sign-up/email',
      { email: other, password: PASSWORD, name: 'Other' },
      { [INVITE_HEADER]: inviteId }
    );

    expect(response.status).toBe(200);
    const user = await deps.db.user.findUniqueOrThrow({
      where: { email: other },
    });
    expect(await membership(user.id)).toBeNull();
    expect(
      (await deps.db.invite.findUniqueOrThrow({ where: { id: inviteId } }))
        .status
    ).toBe('pending');
  });

  test('signing up under the invited address joins with the invited projects', async () => {
    const response = await post(
      '/sign-up/email',
      { email, password: PASSWORD, name: 'Invited' },
      { [INVITE_HEADER]: inviteId }
    );

    expect(response.status).toBe(200);
    const user = await deps.db.user.findUniqueOrThrow({ where: { email } });
    expect(await membership(user.id)).toMatchObject({
      role: 'member',
      projectScope: 'selected',
      invitedById: OWNER.id,
      // Write is what the role gives; only the restriction is stored.
      projects: [
        { projectId: PROJECT_A, level: 'read' },
        { projectId: PROJECT_B, level: null },
      ],
    });
    expect(
      (await deps.db.invite.findUniqueOrThrow({ where: { id: inviteId } }))
        .status
    ).toBe('accepted');
  });
});

test('closed registration refuses an invite used by another address', async () => {
  const result = await invite(`${PREFIX}-closed@openpanel.test`, {
    projectScope: 'all',
    access: [],
  });
  const inviteId = result.type === 'is_invited' ? result.invite.id : '';

  const response = await post(
    '/sign-up/email',
    {
      email: `${PREFIX}-intruder@openpanel.test`,
      password: PASSWORD,
      name: 'Intruder',
    },
    { [INVITE_HEADER]: inviteId },
    authWith({ allowRegistration: false, allowInvitation: true })
  );

  expect(response.status).toBe(403);
});

test('an install with invitations off does not accept one on sign-up', async () => {
  const email = `${PREFIX}-invitations-off@openpanel.test`;
  const result = await invite(email, { projectScope: 'all', access: [] });
  const inviteId = result.type === 'is_invited' ? result.invite.id : '';

  const response = await post(
    '/sign-up/email',
    { email, password: PASSWORD, name: 'Off' },
    { [INVITE_HEADER]: inviteId },
    authWith({ allowInvitation: false })
  );

  expect(response.status).toBe(200);
  const user = await deps.db.user.findUniqueOrThrow({ where: { email } });
  expect(await membership(user.id)).toBeNull();
});

test('inviting someone with a verified account adds them straight away, without an email', async () => {
  const emailsBefore = sentEmails.length;
  const result = await invite(EXISTING.email.toUpperCase(), { role: 'viewer' });

  expect(result).toEqual({ type: 'is_member' });
  expect(sentEmails.length).toBe(emailsBefore);
  expect(await membership(EXISTING.id)).toMatchObject({
    role: 'viewer',
    projectScope: 'selected',
    invitedById: OWNER.id,
    projects: [
      { projectId: PROJECT_A, level: 'read' },
      { projectId: PROJECT_B, level: null },
    ],
  });
  await expect(invite(EXISTING.email)).rejects.toThrow(/already a member/i);
});

test('a project outside the organization is refused before anything is written', async () => {
  const email = `${PREFIX}-foreign@openpanel.test`;
  await expect(
    invite(email, { access: [{ projectId: 'not-ours', level: 'write' }] })
  ).rejects.toThrow('Project not in this organization: not-ours');
  expect(await deps.db.invite.findFirst({ where: { email } })).toBeNull();
});

test('a revoked invite is canceled and no longer listed', async () => {
  const result = await invite(`${PREFIX}-revoked@openpanel.test`);
  const inviteId = result.type === 'is_invited' ? result.invite.id : '';

  await service.revokeInvite(deps, { inviteId, headers: ownerHeaders });

  expect(
    (await deps.db.invite.findUniqueOrThrow({ where: { id: inviteId } })).status
  ).toBe('canceled');
  const listed = await service.getInvites(deps, ORG_ID);
  expect(listed.map((row) => row.id)).not.toContain(inviteId);
  await expect(service.getInviteById(deps, inviteId)).rejects.toThrow(
    'Invite not found'
  );
});

describe('an account that has not verified its address', () => {
  let inviteId: string;

  test('gets an invite link instead of joining straight away', async () => {
    const result = await invite(UNVERIFIED.email);

    expect(result.type).toBe('is_invited');
    inviteId = result.type === 'is_invited' ? result.invite.id : '';
    expect(await membership(UNVERIFIED.id)).toBeNull();
    expect(sentEmails.at(-1)?.to).toBe(UNVERIFIED.email);
  });

  test('another signed-in account cannot accept it', async () => {
    await expect(
      service.acceptInvite(deps, {
        inviteId,
        headers: await signIn(STRANGER.email),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await membership(STRANGER.id)).toBeNull();
  });

  test('signed in under the invited address, it joins with the invited projects', async () => {
    const headers = await signIn(UNVERIFIED.email);

    expect(await service.acceptInvite(deps, { inviteId, headers })).toEqual({
      organizationId: ORG_ID,
    });
    expect(await membership(UNVERIFIED.id)).toMatchObject({
      role: 'member',
      projectScope: 'selected',
      projects: [
        { projectId: PROJECT_A, level: 'read' },
        { projectId: PROJECT_B, level: null },
      ],
    });
    await expect(
      service.acceptInvite(deps, { inviteId, headers })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('an expired invite cannot be accepted', async () => {
    const result = await invite(LATE.email);
    const lateInviteId = result.type === 'is_invited' ? result.invite.id : '';
    await deps.db.invite.update({
      where: { id: lateInviteId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    await expect(
      service.acceptInvite(deps, {
        inviteId: lateInviteId,
        headers: await signIn(LATE.email),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await membership(LATE.id)).toBeNull();
  });
});

describe('removing members', () => {
  test('an admin cannot remove the owner', async () => {
    const owner = await membership(OWNER.id);
    await expect(
      service.removeOrganizationMember(deps, {
        organizationId: ORG_ID,
        memberId: owner?.id ?? '',
        requestedByUserId: ADMIN.id,
        headers: adminHeaders,
      })
    ).rejects.toThrow(/owner/i);
    expect(await membership(OWNER.id)).not.toBeNull();
  });

  test('nobody removes themself', async () => {
    const admin = await membership(ADMIN.id);
    await expect(
      service.removeOrganizationMember(deps, {
        organizationId: ORG_ID,
        memberId: admin?.id ?? '',
        requestedByUserId: ADMIN.id,
        headers: adminHeaders,
      })
    ).rejects.toThrow('You cannot remove yourself from the organization');
  });

  test('an admin removes a member, grants and all', async () => {
    const existing = await membership(EXISTING.id);

    await service.removeOrganizationMember(deps, {
      organizationId: ORG_ID,
      memberId: existing?.id ?? '',
      requestedByUserId: ADMIN.id,
      headers: adminHeaders,
    });

    expect(await membership(EXISTING.id)).toBeNull();
    expect(
      await deps.db.memberProject.count({
        where: { memberId: existing?.id ?? '' },
      })
    ).toBe(0);
  });
});

test('an owner removes another owner', async () => {
  const coOwner = await deps.db.member.create({
    data: { organizationId: ORG_ID, userId: STRANGER.id, role: 'owner' },
  });

  await service.removeOrganizationMember(deps, {
    organizationId: ORG_ID,
    memberId: coOwner.id,
    requestedByUserId: OWNER.id,
    headers: ownerHeaders,
  });

  expect(await membership(STRANGER.id)).toBeNull();
});

test('a lock that cannot be released does not fail the removal', async () => {
  const coOwner = await deps.db.member.create({
    data: { organizationId: ORG_ID, userId: STRANGER.id, role: 'owner' },
  });
  const releaseLock = mock(() => Promise.reject(new Error('redis is down')));
  const redis = new Proxy(deps.redis, {
    get: (target, key) => {
      if (key === 'eval') {
        return releaseLock;
      }
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  await service.removeOrganizationMember(
    await testServiceDeps({ auth, redis }),
    {
      organizationId: ORG_ID,
      memberId: coOwner.id,
      requestedByUserId: OWNER.id,
      headers: ownerHeaders,
    }
  );

  expect(releaseLock).toHaveBeenCalledTimes(1);
  expect(await membership(STRANGER.id)).toBeNull();
  await deps.redis.del(`lock:remove-member:${ORG_ID}`);
});

test('two owners removing each other at once leave one owner', async () => {
  const owner = await membership(OWNER.id);
  const coOwner = await deps.db.member.create({
    data: { organizationId: ORG_ID, userId: STRANGER.id, role: 'owner' },
  });
  const coOwnerHeaders = await signIn(STRANGER.email);

  const results = await Promise.allSettled([
    service.removeOrganizationMember(deps, {
      organizationId: ORG_ID,
      memberId: coOwner.id,
      requestedByUserId: OWNER.id,
      headers: ownerHeaders,
    }),
    service.removeOrganizationMember(deps, {
      organizationId: ORG_ID,
      memberId: owner?.id ?? '',
      requestedByUserId: STRANGER.id,
      headers: coOwnerHeaders,
    }),
  ]);

  expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(
    1
  );
  expect(
    await deps.db.member.count({
      where: { organizationId: ORG_ID, role: 'owner' },
    })
  ).toBe(1);

  // Either may have won; the tests below act as the original owner.
  await deps.db.member.deleteMany({
    where: { organizationId: ORG_ID, userId: { in: [OWNER.id, STRANGER.id] } },
  });
  await deps.db.member.create({
    data: { organizationId: ORG_ID, userId: OWNER.id, role: 'owner' },
  });
});

test('an invite left open by a direct add does not let a removed member back in', async () => {
  const result = await invite(STRANGER.email);
  const inviteId = result.type === 'is_invited' ? result.invite.id : '';
  await deps.db.user.update({
    where: { id: STRANGER.id },
    data: { emailVerified: true },
  });
  expect((await invite(STRANGER.email)).type).toBe('is_member');
  const member = await membership(STRANGER.id);
  await service.removeOrganizationMember(deps, {
    organizationId: ORG_ID,
    memberId: member?.id ?? '',
    requestedByUserId: OWNER.id,
    headers: ownerHeaders,
  });

  await expect(
    service.acceptInvite(deps, {
      inviteId,
      headers: await signIn(STRANGER.email),
    })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(await membership(STRANGER.id)).toBeNull();
});

test('an existing member is told so when accepting an invite', async () => {
  const stale = await deps.db.invite.create({
    data: {
      id: `${PREFIX}-stale`,
      email: ADMIN.email,
      organizationId: ORG_ID,
      role: 'member',
      createdById: OWNER.id,
      expiresAt: new Date(Date.now() + 60_000),
    },
  });

  await expect(
    service.acceptInvite(deps, { inviteId: stale.id, headers: adminHeaders })
  ).rejects.toThrow('You are already a member of this organization');
  expect((await membership(ADMIN.id))?.role).toBe('admin');
});

test('revoking an accepted invite leaves it accepted', async () => {
  const accepted = await deps.db.invite.findFirstOrThrow({
    where: { organizationId: ORG_ID, status: 'accepted' },
  });

  await expect(
    service.revokeInvite(deps, { inviteId: accepted.id, headers: ownerHeaders })
  ).rejects.toThrow('This invitation is no longer pending');
  expect(
    (await deps.db.invite.findUniqueOrThrow({ where: { id: accepted.id } }))
      .status
  ).toBe('accepted');
});

describe('a member whose grants cannot all be written', () => {
  test('a project deleted while the invite was open is skipped, not widened', async () => {
    const projectId = `${PREFIX}-short-lived`;
    await deps.db.project.create({
      data: { id: projectId, name: 'Short-lived', organizationId: ORG_ID },
    });
    await deps.db.invite.deleteMany({ where: { email: LATE.email } });
    const result = await invite(LATE.email, {
      access: [
        { projectId, level: 'write' },
        { projectId: PROJECT_A, level: 'read' },
      ],
    });
    const inviteId = result.type === 'is_invited' ? result.invite.id : '';
    await deps.db.project.delete({ where: { id: projectId } });

    await service.acceptInvite(deps, {
      inviteId,
      headers: await signIn(LATE.email),
    });

    expect(await membership(LATE.id)).toMatchObject({
      projectScope: 'selected',
      projects: [{ projectId: PROJECT_A, level: 'read' }],
    });
  });

  test('a membership without its grants yet reaches no project', async () => {
    const created = await auth.api.addMember({
      body: {
        userId: STRANGER.id,
        organizationId: ORG_ID,
        role: 'member',
      },
    });

    expect(created.projectScope).toBe('selected');
    expect((await membership(STRANGER.id))?.projects).toEqual([]);
  });
});
