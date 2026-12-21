// The dashboard's deletion procedures, with the real permission ladder over
// fake lookups: only organization admins may delete, members may see status.

import { expect, mock, test } from 'bun:test';
import { stubHttpCtx } from '../../../test/rpc-fixtures';
import { makeTrpcContext } from '../../rpc/base';
import type { Services } from '../../services';
import type { CookieOptions } from '../../shared/cookie';
import { createAccessChecks } from '../auth/src/access';
import { profileRouter } from './profile.rpc';

const COOKIE_OPTIONS: CookieOptions = {
  domain: '.openpanel.dev',
  secure: true,
  sameSite: 'lax',
  httpOnly: true,
  path: '/',
};

const REF = { profileId: 'person@example.test', projectId: 'proj_1' };
const DELETION = {
  id: '0193e7a2-0000-7000-8000-000000000000',
  status: 'pending' as const,
  requestedAt: new Date('2026-12-15T10:00:00.000Z'),
  hiddenAt: null,
  completedAt: null,
};
const ADMIN_ROLES = new Set(['owner', 'admin']);

function callerWithRole(role: string) {
  const request = mock((_projectId: string, _profileId: string) =>
    Promise.resolve(DELETION)
  );
  const findOpen = mock((_projectId: string, _profileId: string) =>
    Promise.resolve(DELETION)
  );
  const organizationAccess = { role };
  const checks = createAccessChecks({
    getProjectAccess: () => Promise.resolve({ level: 'write' }),
    canWriteProject: () => true,
    getOrganizationAccess: () => Promise.resolve(organizationAccess),
    isOrganizationAdmin: (access) => ADMIN_ROLES.has(access?.role ?? ''),
    getProjectById: () => Promise.resolve({ organizationId: 'org_1' }),
  });
  const services = {
    auth: {
      ...checks,
      getOrganizationAccess: () => Promise.resolve(organizationAccess),
    },
    profileDeletion: { request, findOpen },
  } as unknown as Services;
  const { ctx } = stubHttpCtx({ services });
  return {
    request,
    findOpen,
    caller: makeTrpcContext(ctx, new Headers(), {
      cookieOptions: COOKIE_OPTIONS,
    }).then((trpcCtx) => profileRouter.createCaller(trpcCtx)),
  };
}

test('an organization admin requests a deletion through the shared service', async () => {
  const { caller, request } = callerWithRole('admin');
  expect(await (await caller).requestDeletion(REF)).toEqual(DELETION);
  expect(request).toHaveBeenCalledWith(REF.projectId, REF.profileId);
});

test('a member who is not an admin is refused and nothing is requested', async () => {
  const { caller, request } = callerWithRole('member');
  await expect((await caller).requestDeletion(REF)).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'Only organization admins can delete profiles',
  });
  expect(request).not.toHaveBeenCalled();
});

test('a member can see the open deletion of a profile', async () => {
  const { caller, findOpen } = callerWithRole('member');
  expect(await (await caller).openDeletion(REF)).toEqual(DELETION);
  expect(findOpen).toHaveBeenCalledWith(REF.projectId, REF.profileId);
});

test('an empty profile id is rejected at the input boundary', async () => {
  const { caller } = callerWithRole('admin');
  await expect(
    (await caller).requestDeletion({ ...REF, profileId: '' })
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});
