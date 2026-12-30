import { APIError } from 'better-auth';
import type { getSessionFromCtx } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { generateRandomString } from 'better-auth/crypto';
import type { Db } from '../../../context';

type AuthContext = Parameters<typeof getSessionFromCtx>[0];
export const SSO_FLOW_SECONDS = 5 * 60;

// Better Auth's two-factor endpoints consume this challenge and create the
// account session. The SSO continuation checks that same user afterwards.
export async function challengeSecondFactor(ctx: AuthContext, userId: string) {
  const identifier = `2fa-${generateRandomString(32)}`;
  const expiresAt = new Date(Date.now() + SSO_FLOW_SECONDS * 1000);
  const adapter = ctx.context.internalAdapter;
  await adapter.createVerificationValue({
    identifier,
    value: userId,
    expiresAt,
  });
  await adapter.createVerificationValue({
    identifier: `2fa-attempts-${identifier}`,
    value: '0',
    expiresAt,
  });
  const cookie = ctx.context.createAuthCookie('two_factor', {
    maxAge: SSO_FLOW_SECONDS,
  });
  await ctx.setSignedCookie(
    cookie.name,
    identifier,
    ctx.context.secret,
    cookie.attributes
  );
}

export async function verifySso(
  ctx: AuthContext,
  db: Db,
  { identityId, userId }: { identityId: string; userId: string },
  currentSessionId?: string
) {
  async function record(sessionId: string) {
    await db.organizationSsoVerification.upsert({
      where: { sessionId_identityId: { sessionId, identityId } },
      create: { sessionId, identityId },
      update: { verifiedAt: new Date() },
    });
  }
  if (currentSessionId) {
    return record(currentSessionId);
  }
  const adapter = ctx.context.internalAdapter;
  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user || user.twoFactorEnabled || user.deletedAt) {
    throw new APIError('FORBIDDEN');
  }
  const session = await adapter.createSession(userId);
  await record(session.id);
  await setSessionCookie(ctx, {
    user: { ...user, name: user.name ?? user.email },
    session,
  });
}
