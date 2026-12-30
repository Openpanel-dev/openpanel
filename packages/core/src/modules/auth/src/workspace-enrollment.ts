import type { OrganizationSso } from '@openpanel/db/src/prisma-client';
import { z } from 'zod';
import type { ServiceDeps } from '../../../services';
import { clearMemberAccessCache } from '../../organization/organization.service';
import { zStartSso } from '../auth.constants';
import { getIsRegistrationAllowed } from './registration';

// Prisma uses ILIKE for case-insensitive equality on Postgres.
export function workspaceEmailFilter(email: string) {
  return {
    equals: email.replace(/[\\%_]/g, '\\$&'),
    mode: 'insensitive' as const,
  };
}

export const proof = z.object({
  connectionId: z.string(),
  email: z.string(),
  subject: z.string(),
  userId: z.string().nullable(),
  identityId: z.string().optional(),
  codeHash: z.string().optional(),
  inviteId: zStartSso.shape.inviteId,
  githubOrgId: z.string().optional(),
});

// Never merge on email. A concurrent signup or a subject already assigned to
// another member must roll back the entire enrollment, including any invite.
export async function enrollWorkspaceIdentity(
  deps: Pick<ServiceDeps, 'db' | 'config'>,
  connection: OrganizationSso,
  data: z.infer<typeof proof>,
  mailboxConfirmed = false
) {
  const { email, subject, userId, githubOrgId, inviteId, connectionId } = data;
  const { organizationId } = connection;
  // Workspace issuers and admin-copyable invitations cannot prove mailbox ownership.
  if (!userId && connection.provider === 'oidc' && !mailboxConfirmed) {
    throw new Error('Email confirmation required');
  }
  if (!(userId || (await getIsRegistrationAllowed(deps, inviteId)))) {
    throw new Error('Registration is closed');
  }
  const result = await deps.db.$transaction(async (tx) => {
    const where = {
      id: userId ?? undefined,
      deletedAt: null,
      email: workspaceEmailFilter(email),
    };
    const select = { id: true };
    const user = userId
      ? await tx.user.findFirstOrThrow({ where, select })
      : await tx.user.create({
          data: { email, name: email, emailVerified: true },
          select,
        });
    let member = await tx.member.findUnique({
      where: { organizationId_userId: { organizationId, userId: user.id } },
      select: { id: true, role: true },
    });
    if (!connection.enabled) {
      if (member?.role !== 'owner') {
        throw new Error('Only an owner can activate SSO');
      }
      await tx.organizationSso.update({
        where: { id: connectionId, enabled: false },
        data: { enabled: true, githubOrgId },
      });
    }
    const joining = !member;
    if (!member) {
      const expiresAt = { gt: new Date() };
      const invite = await tx.invite.findFirst({
        where: { organizationId, email: where.email, expiresAt },
      });
      // Don't let the default role override a pending project's restrictions,
      // or grant an invitation's privileges on the issuer's word alone.
      if (
        invite?.id !== inviteId ||
        (invite && deps.config.auth.allowInvitation === false)
      ) {
        throw new Error('Use the invitation sent to your email');
      }
      if (invite) {
        await tx.invite.delete({ where: { id: invite.id } });
      }
      member = await tx.member.create({
        data: {
          organizationId,
          userId: user.id,
          email,
          role: invite?.role ?? 'viewer',
          invitedById: invite?.createdById,
          projectScope: invite?.projectScope ?? 'all',
          projects:
            invite?.projectScope === 'selected'
              ? {
                  create: invite.projectAccess.map(({ projectId, level }) => ({
                    projectId,
                    level: level === 'read' ? 'read' : null,
                  })),
                }
              : undefined,
        },
        select: { id: true, role: true },
      });
    }
    const identity = await tx.organizationSsoIdentity.upsert({
      where: { connectionId_subject: { connectionId, subject } },
      update: {},
      create: { memberId: member.id, connectionId, subject },
      select: { id: true, memberId: true },
    });
    if (identity.memberId !== member.id) {
      throw new Error('This identity belongs to another member');
    }
    return { id: identity.id, joining, userId: user.id };
  });
  if (result.joining) {
    await clearMemberAccessCache(deps, {
      userId: result.userId,
      organizationId,
    });
  }
  return { identityId: result.id, userId: result.userId };
}
