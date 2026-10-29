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
  clearMemberAccessCache,
  grantInvitedProjects,
} from '../../organization/organization.service';

interface OrganizationPluginDeps {
  db: Db;
  config: CoreConfig;
}

const INVITATION_EXPIRES_IN_SECONDS = 3 * 24 * 60 * 60;
// Neither was ever capped; the plugin's default of 100 would be a new limit.
const NO_LIMIT = Number.POSITIVE_INFINITY;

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
  const clearCache = ({
    member,
  }: {
    member: { userId: string; organizationId: string };
  }) => clearMemberAccessCache(deps, member);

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
          projectScope: {
            type: ['all', 'selected'],
            required: false,
            defaultValue: 'all',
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
      beforeAcceptInvitation: () => {
        if (deps.config.auth.allowInvitation === false) {
          throw new APIError('FORBIDDEN', {
            message: 'Invitations are not allowed',
          });
        }
        return Promise.resolve();
      },
      afterAcceptInvitation: ({ invitation, member }) =>
        grantInvitedProjects(deps, { invitation, member }),
      afterAddMember: clearCache,
      afterRemoveMember: clearCache,
      afterUpdateMemberRole: clearCache,
    },
  });
}
