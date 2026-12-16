import { APIError } from 'better-auth';
import { organization } from 'better-auth/plugins';
import { createAccessControl } from 'better-auth/plugins/access';
import {
  adminAc,
  defaultStatements,
  memberAc,
  ownerAc,
} from 'better-auth/plugins/organization/access';
import { sendEmail } from '../../../clients/email';
import type { CoreConfig } from '../../../config';
import type { Db } from '../../../context';
import {
  claimInviteCancellation,
  clearMemberAccessCache,
  grantInvitedProjects,
  isOrganizationMember,
  retirePendingInvites,
} from '../../organization/organization.service';

interface OrganizationPluginDeps {
  db: Db;
  config: CoreConfig;
}

interface Membership {
  userId: string;
  organizationId: string;
}

const INVITATION_EXPIRES_IN_SECONDS = 3 * 24 * 60 * 60;
// Neither was ever capped; the plugin's default of 100 would be a new limit. It
// also becomes Prisma's `take`, which refuses Infinity and anything above int32.
const NO_LIMIT = 2_147_483_647;

/**
 * Only the plugin's own endpoints check these; every tRPC procedure still runs
 * our access ladder first. A viewer reads exactly what a member reads here: the
 * difference between the two is project write, which the ladder owns.
 */
const ac = createAccessControl(defaultStatements);
const roles = {
  owner: ac.newRole(ownerAc.statements),
  admin: ac.newRole(adminAc.statements),
  member: ac.newRole(memberAc.statements),
  viewer: ac.newRole(memberAc.statements),
};

/**
 * Our `organizations`, `members` and `invites` tables, managed by better-auth.
 * Organizations are created by onboarding (it sets up the trial) and deleted by
 * the scheduled-deletion cron, so the plugin does neither.
 */
export function organizationPlugin(deps: OrganizationPluginDeps) {
  const clearCache = ({ member }: { member: Membership }) =>
    clearMemberAccessCache(deps, member);

  // An invite still open after a direct add or a removal would let a removed
  // member back in.
  const settleMembership = async ({
    member,
    user,
  }: {
    member: Membership;
    user: { email: string };
  }) => {
    await clearMemberAccessCache(deps, member);
    await retirePendingInvites(deps, {
      organizationId: member.organizationId,
      email: user.email,
    });
  };

  return organization({
    ac,
    roles,
    allowUserToCreateOrganization: false,
    disableOrganizationDeletion: true,
    invitationExpiresIn: INVITATION_EXPIRES_IN_SECONDS,
    membershipLimit: NO_LIMIT,
    invitationLimit: NO_LIMIT,
    // The invite link went to that address, and acceptance requires it.
    requireEmailVerificationOnInvitation: false,
    schema: {
      member: {
        additionalFields: {
          // Accepting an invite creates the member before its grants are
          // written: until then it must reach nothing, not everything.
          projectScope: {
            type: ['all', 'selected'],
            required: false,
            defaultValue: 'selected',
          },
          invitedById: { type: 'string', required: false },
        },
      },
      invitation: {
        modelName: 'invite',
        fields: { inviterId: 'createdById' },
        additionalFields: {
          projectScope: {
            type: ['all', 'selected'],
            required: false,
            defaultValue: 'all',
          },
        },
      },
    },
    sendInvitationEmail: async ({ id, email, organization: invitedTo }) => {
      const url = new URL('/onboarding', deps.config.dashboardUrl);
      url.searchParams.set('inviteId', id);
      await sendEmail('invite', {
        to: email,
        data: { url: url.toString(), organizationName: invitedTo.name },
      });
    },
    organizationHooks: {
      beforeAcceptInvitation: async ({ invitation, user }) => {
        if (deps.config.auth.allowInvitation === false) {
          throw new APIError('FORBIDDEN', {
            message: 'Invitations are not allowed',
          });
        }
        const isMember = await isOrganizationMember(deps, {
          organizationId: invitation.organizationId,
          userId: user.id,
        });
        if (isMember) {
          throw new APIError('BAD_REQUEST', {
            message: 'You are already a member of this organization',
          });
        }
      },
      beforeCancelInvitation: async ({ invitation }) => {
        if (!(await claimInviteCancellation(deps, invitation.id))) {
          throw new APIError('BAD_REQUEST', {
            message: 'This invitation is no longer pending',
          });
        }
      },
      afterAcceptInvitation: ({ invitation, member }) =>
        grantInvitedProjects(deps, { invitation, member }),
      afterAddMember: settleMembership,
      afterRemoveMember: settleMembership,
      afterUpdateMemberRole: clearCache,
    },
  });
}
