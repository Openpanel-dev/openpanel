// `enforceAccess` only sees a top-level `projectId` / `organizationId`, so
// anything resolved from another id needs its own explicit check in the handler.
//
// `getInvite` has no rate limiting yet.

import { z } from 'zod';
import {
  createTRPCRouter,
  protectedProcedure,
  protectedProcedureWithoutAccess,
  publicProcedure,
} from '../../rpc/base';
import { TRPCBadRequestError, TRPCForbiddenError } from '../../rpc/errors';
import { ssoChallenges } from '../../shared/sso-access';
import {
  zEditOrganization,
  zInviteUser,
  zUpdateMemberAccess,
} from './organization.constants';

export const organizationRouter = createTRPCRouter({
  get: protectedProcedure
    .input(z.object({ organizationId: z.string() }))
    .query(async ({ input, ctx }) => {
      return ctx.services.organization.get(input.organizationId);
    }),

  list: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.userId;
    const [organizations, pending] = await Promise.all([
      ctx.services.organization.list(userId),
      ssoChallenges(ctx.db, userId),
    ]);
    return organizations.map((org) =>
      pending.has(org.id)
        ? { id: org.id, name: org.name, ssoRequired: true as const }
        : { ...org, ssoRequired: false as const }
    );
  }),

  // Membership-exempt on purpose: any logged-in user may ask whether they have
  // access to a given org. Returns null when they're not a member (instead of
  // throwing), which the org-layout guard uses to render a not-found page.
  myAccess: protectedProcedureWithoutAccess
    .input(z.object({ organizationId: z.string() }))
    .query(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      const access = await ctx.services.auth.getOrganizationAccess({
        userId,
        organizationId: input.organizationId,
      });
      if (!access) {
        return null;
      }
      return { role: access.role };
    }),

  update: protectedProcedure
    .input(zEditOrganization)
    .mutation(async ({ input, ctx }) => {
      await ctx.services.auth.requireOrganizationAdmin({
        userId: ctx.session.userId,
        organizationId: input.id,
      });
      return ctx.services.organization.update(input);
    }),

  delete: protectedProcedure
    .input(z.object({ organizationId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      await ctx.services.auth.requireOrganizationAdmin({
        userId: ctx.session.userId,
        organizationId: input.organizationId,
      });
      await ctx.services.organization.scheduleDeletion(input.organizationId);
      return true;
    }),

  cancelDeletion: protectedProcedure
    .input(z.object({ organizationId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      await ctx.services.auth.requireOrganizationAdmin({
        userId: ctx.session.userId,
        organizationId: input.organizationId,
      });
      await ctx.services.organization.cancelDeletion(input.organizationId);
      return true;
    }),

  inviteUser: protectedProcedure
    .input(zInviteUser)
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      await ctx.services.auth.requireOrganizationAdmin({
        userId: ctx.session.userId,
        organizationId: input.organizationId,
      });
      return ctx.services.organization.inviteUser({
        organizationId: input.organizationId,
        email: input.email,
        role: input.role,
        projectScope: input.projectScope,
        access: input.access,
        invitedById: userId,
      });
    }),

  revokeInvite: protectedProcedure
    .input(z.object({ inviteId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const invite = await ctx.services.organization.getInviteOrThrow(
        input.inviteId
      );
      await ctx.services.auth.requireOrganizationAdmin({
        userId: ctx.session.userId,
        organizationId: invite.organizationId,
      });
      return ctx.services.organization.revokeInvite(input.inviteId);
    }),

  removeMember: protectedProcedure
    .input(
      z.object({
        organizationId: z.string(),
        userId: z.string(),
        id: z.string(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const requestedByUserId = ctx.session.userId;
      await ctx.services.auth.requireOrganizationAdmin({
        userId: ctx.session.userId,
        organizationId: input.organizationId,
      });
      await ctx.services.organization.removeMember({
        organizationId: input.organizationId,
        memberId: input.id,
        targetUserId: input.userId,
        requestedByUserId,
      });
    }),

  updateMemberAccess: protectedProcedure
    .input(zUpdateMemberAccess)
    .mutation(async ({ input, ctx }) => {
      const userId = ctx.session.userId;
      if (input.userId === userId) {
        throw new TRPCForbiddenError('You cannot update your own access');
      }
      await ctx.services.auth.requireOrganizationAdmin({
        userId: ctx.session.userId,
        organizationId: input.organizationId,
      });
      return ctx.services.organization.updateMemberAccess({
        organizationId: input.organizationId,
        targetUserId: input.userId,
        projectScope: input.projectScope,
        access: input.access,
      });
    }),

  members: protectedProcedure
    .input(z.object({ organizationId: z.string() }))
    .query(async ({ input, ctx }) => {
      await ctx.services.auth.requireOrganizationAdmin({
        userId: ctx.session.userId,
        organizationId: input.organizationId,
      });
      return ctx.services.organization.members(input.organizationId);
    }),

  invitations: protectedProcedure
    .input(z.object({ organizationId: z.string() }))
    .query(async ({ input, ctx }) => {
      await ctx.services.auth.requireOrganizationAdmin({
        userId: ctx.session.userId,
        organizationId: input.organizationId,
      });
      return ctx.services.organization.invitations(input.organizationId);
    }),

  // Membership-exempt: the caller is not a member yet. The service binds the
  // invite to the session's email.
  acceptInvite: protectedProcedureWithoutAccess
    .input(z.object({ inviteId: z.string() }))
    .mutation(({ input, ctx }) =>
      ctx.services.organization.acceptInvite({
        userId: ctx.session.userId,
        inviteId: input.inviteId,
      })
    ),

  getInvite: publicProcedure
    .input(z.object({ inviteId: z.string().optional() }))
    .query(async ({ input, ctx }) => {
      if (!input.inviteId) {
        throw new TRPCBadRequestError('Invite ID is required');
      }
      return ctx.services.organization.getInvite(input.inviteId);
    }),
});
