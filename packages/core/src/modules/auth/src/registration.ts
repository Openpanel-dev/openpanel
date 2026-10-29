import type { ServiceDeps } from '../../../services';

type RegistrationDeps = Pick<ServiceDeps, 'db' | 'config'>;

const NUL = '\0';

/**
 * Whether a *new* user may be created right now.
 *
 * This must only be consulted at the point where we know the account does not
 * exist yet. Calling it before an identity is known (e.g. when kicking off an
 * OAuth redirect) would reject returning users too, since we cannot tell a
 * sign-in from a sign-up at that stage.
 */
export async function getIsRegistrationAllowed(
  deps: RegistrationDeps,
  invite?: { inviteId: string; email?: string } | null
) {
  const { allowRegistration, allowInvitation } = deps.config.auth;
  if (allowRegistration === undefined) {
    return true;
  }

  // 1. First user is always allowed
  const anyUser = await deps.db.user.findFirst({ select: { id: true } });
  if (!anyUser) {
    return true;
  }

  // 2. An invite admits only the address it was sent to, as acceptance does.
  // The sign-up page asks before it knows the address; creating the user
  // always passes it.
  if (invite) {
    if (allowInvitation === false) {
      return false;
    }

    // Postgres text cannot hold NUL: no invite matches, and the lookup would throw.
    if (invite.inviteId.includes(NUL)) {
      return false;
    }

    const pending = await deps.db.invite.findFirst({
      where: {
        id: invite.inviteId,
        email:
          invite.email === undefined
            ? undefined
            : { equals: invite.email, mode: 'insensitive' },
        status: 'pending',
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });

    return pending !== null;
  }

  return allowRegistration;
}
