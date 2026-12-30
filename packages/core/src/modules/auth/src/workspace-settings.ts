import { encrypt } from '@openpanel/shared/server';
import type { z } from 'zod';
import type { CoreConfig } from '../../../config';
import type { Db, Session } from '../../../context';
import { TRPCBadRequestError, TRPCForbiddenError } from '../../../rpc/errors';
import type { ServiceDeps } from '../../../services';
import { SSO_MAX_AGE_MS } from '../../../shared/sso-access';
import type { zWorkspaceSso } from '../auth.constants';
import { isOAuthClientConfigured } from './oauth';

type Deps = Pick<ServiceDeps, 'db' | 'config'>;

export function workspaceCallback({ auth }: CoreConfig, provider: string) {
  return provider === 'github' || provider === 'google'
    ? auth[provider].redirectUri
    : auth.oidcRedirectUri;
}

function freshVerification(sessionId: string) {
  return {
    sessionId,
    verifiedAt: { gt: new Date(Date.now() - SSO_MAX_AGE_MS) },
  };
}

function encryptSecret(config: CoreConfig, secret: string) {
  if (!config.encryptionKey) {
    throw new TRPCBadRequestError(
      'Set ENCRYPTION_KEY before configuring an OIDC provider'
    );
  }
  return encrypt(config.encryptionKey, secret);
}

export async function isWorkspaceOwner(
  db: Db,
  organizationId: string,
  userId: string
) {
  const where = { organizationId, userId, role: 'owner' as const };
  return (await db.member.count({ where })) > 0;
}

export async function workspaceInfo(
  db: Db,
  organizationId: string,
  { userId, session }: Session
) {
  const where = { organizationId };
  const organization = { select: { name: true } };
  const row = await db.organizationSso.findUnique({
    where,
    include: { organization },
  });
  if (!row) {
    return null;
  }
  const verifications = {
    where: freshVerification(session?.id ?? ''),
    select: { sessionId: true },
  };
  const ssoIdentity = { select: { connectionId: true, verifications } };
  const member = userId
    ? await db.member.findUnique({
        where: { organizationId_userId: { organizationId, userId } },
        select: { role: true, ssoIdentity },
      })
    : null;
  const owner = member?.role === 'owner';
  if (!(row.enabled || owner)) {
    return null;
  }
  const identity =
    member?.ssoIdentity?.connectionId === row.id ? member.ssoIdentity : null;
  return {
    name: row.organization.name,
    provider: row.provider,
    target: owner ? row.target : undefined,
    enabled: row.enabled,
    autoRedirect: row.autoRedirect,
    requireSso: row.requireSso,
    linked: !!identity,
    verified: Boolean(identity?.verifications.length),
  };
}

export async function changeSso(
  { db, config }: Deps,
  { userId, session }: Session,
  { organizationId, change }: z.infer<typeof zWorkspaceSso>
) {
  if (!(userId && session)) {
    throw new TRPCForbiddenError('Sign in to change SSO settings');
  }
  if (change === 'unlink') {
    const member = { organizationId, userId };
    const connection = { requireSso: false };
    const { count } = await db.organizationSsoIdentity.deleteMany({
      where: { member, connection },
    });
    if (!count) {
      throw new TRPCBadRequestError(
        'You can remove your sign-in only when SSO is optional'
      );
    }
    return;
  }
  if (!(await isWorkspaceOwner(db, organizationId, userId))) {
    throw new TRPCForbiddenError('Only owners can manage SSO');
  }
  const connections = db.organizationSso;
  if (change === 'disconnect') {
    await connections.deleteMany({ where: { organizationId } });
    return;
  }
  const encryptedSecret =
    'clientSecret' in change && change.clientSecret
      ? encryptSecret(config, change.clientSecret)
      : undefined;
  if ('provider' in change) {
    const { provider, target } = change;
    const available =
      provider === 'oidc' || isOAuthClientConfigured(config.auth[provider]);
    if (!available) {
      throw new TRPCBadRequestError('Configure the OAuth app first');
    }
    const clientId = provider === 'oidc' ? change.clientId : undefined;
    const connection = { organizationId, provider, target };
    const data = { ...connection, clientId, encryptedSecret };
    const { count } = await connections.createMany({
      data: [data],
      skipDuplicates: true,
    });
    if (!count) {
      throw new TRPCBadRequestError('Disconnect the current provider first');
    }
    return;
  }
  // Require a verified owner in the same write that switches on enforcement.
  const { requireSso, autoRedirect } = change;
  const proof = {
    member: { organizationId, userId, role: 'owner' as const },
    verifications: { some: freshVerification(session.id) },
  };
  const { count } = await connections.updateMany({
    where: {
      organizationId,
      provider: encryptedSecret ? 'oidc' : undefined,
      ...(requireSso && { enabled: true, identities: { some: proof } }),
    },
    data: { requireSso, autoRedirect, encryptedSecret },
  });
  if (!count) {
    throw new TRPCBadRequestError(
      requireSso
        ? 'Sign in with SSO before requiring it for everyone'
        : 'No matching SSO provider'
    );
  }
}
