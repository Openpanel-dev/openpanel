import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { testCoreConfig } from '../../../../test/config-fixture';
import type { ServiceDeps } from '../../../services';
import { getIsRegistrationAllowed } from './registration';

const EXISTING_USER = { id: 'user_1' };
const mockFirstUser = mock(
  async (): Promise<{ id: string } | null> => EXISTING_USER
);
const mockInviteFindFirst = mock(
  async (_query: unknown): Promise<{ id: string } | null> => null
);
const INVITE = { inviteId: 'invite-1', email: 'ada@example.com' };

/**
 * ALLOW_REGISTRATION / ALLOW_INVITATION arrive as `config.auth`, where
 * `undefined` is "unset" (cloud) and the loader has already resolved the
 * `!== 'false'` reading.
 */
function depsWith(auth: {
  allowRegistration?: boolean;
  allowInvitation?: boolean;
}): ServiceDeps {
  const base = testCoreConfig();
  return {
    db: {
      user: { findFirst: mockFirstUser },
      invite: { findFirst: mockInviteFindFirst },
    },
    config: testCoreConfig({ auth: { ...base.auth, ...auth } }),
  } as unknown as ServiceDeps;
}

beforeEach(() => {
  mockFirstUser.mockClear();
  mockInviteFindFirst.mockClear();
  // Not the first user unless a test says otherwise
  mockFirstUser.mockResolvedValue(EXISTING_USER);
  mockInviteFindFirst.mockResolvedValue(null);
});

describe('getIsRegistrationAllowed', () => {
  it('allows everything in cloud (ALLOW_REGISTRATION unset)', async () => {
    expect(await getIsRegistrationAllowed(depsWith({}))).toBe(true);
    expect(mockFirstUser).not.toHaveBeenCalled();
  });

  it('allows the very first user even when registration is disabled', async () => {
    mockFirstUser.mockResolvedValue(null);

    expect(
      await getIsRegistrationAllowed(depsWith({ allowRegistration: false }))
    ).toBe(true);
  });

  it('blocks a new user with no invite when registration is disabled', async () => {
    expect(
      await getIsRegistrationAllowed(depsWith({ allowRegistration: false }))
    ).toBe(false);
  });

  it('allows a new user holding a valid invite when registration is disabled', async () => {
    mockInviteFindFirst.mockResolvedValue({ id: 'invite-1' });

    expect(
      await getIsRegistrationAllowed(
        depsWith({ allowRegistration: false, allowInvitation: true }),
        INVITE
      )
    ).toBe(true);
  });

  it('looks for a pending, unexpired invite sent to the same address', async () => {
    await getIsRegistrationAllowed(
      depsWith({ allowRegistration: false, allowInvitation: true }),
      INVITE
    );

    expect(mockInviteFindFirst).toHaveBeenCalledTimes(1);
    expect(mockInviteFindFirst.mock.calls[0]?.[0]).toMatchObject({
      where: {
        id: 'invite-1',
        email: { equals: 'ada@example.com', mode: 'insensitive' },
        status: 'pending',
        expiresAt: { gt: expect.any(Date) },
      },
    });
  });

  it('checks the invite alone when the address is not known yet', async () => {
    mockInviteFindFirst.mockResolvedValue({ id: 'invite-1' });

    expect(
      await getIsRegistrationAllowed(
        depsWith({ allowRegistration: false, allowInvitation: true }),
        { inviteId: 'invite-1' }
      )
    ).toBe(true);
    expect(mockInviteFindFirst.mock.calls[0]?.[0]).toMatchObject({
      where: { id: 'invite-1', email: undefined, status: 'pending' },
    });
  });

  it('blocks an unknown invite, or one for another address', async () => {
    mockInviteFindFirst.mockResolvedValue(null);

    expect(
      await getIsRegistrationAllowed(
        depsWith({ allowRegistration: false, allowInvitation: true }),
        { inviteId: 'nope', email: 'ada@example.com' }
      )
    ).toBe(false);
  });

  it('blocks a valid invite when invitations are disabled', async () => {
    mockInviteFindFirst.mockResolvedValue({ id: 'invite-1' });

    expect(
      await getIsRegistrationAllowed(
        depsWith({ allowRegistration: false, allowInvitation: false }),
        INVITE
      )
    ).toBe(false);
    expect(mockInviteFindFirst).not.toHaveBeenCalled();
  });

  it('allows open self-hosted registration', async () => {
    expect(
      await getIsRegistrationAllowed(depsWith({ allowRegistration: true }))
    ).toBe(true);
  });

  it('refuses a NUL in an invite id without asking the database', async () => {
    expect(
      await getIsRegistrationAllowed(
        depsWith({ allowRegistration: false, allowInvitation: true }),
        { inviteId: 'inv\0ite' }
      )
    ).toBe(false);
    expect(mockInviteFindFirst).not.toHaveBeenCalled();
  });
});
