import { defineRoutes } from '../../http/define';
import {
  zProfileDeletionParams,
  zProfileDeletionStatusParams,
} from './profile-deletion.constants';

const MANAGE_TAGS = ['Manage'];
const ACCEPTED = 202;
const PROJECT_NOT_FOUND = {
  error: 'Not Found',
  message: 'Project not found',
};

export const profileDeletionRoutes = defineRoutes((app) =>
  app
    .delete(
      '/manage/projects/:id/profiles/:profileId',
      async ({ client, ctx, params, status }) => {
        const project = await ctx.services.project.getProjectForOrganization(
          params.id,
          client.organizationId
        );
        if (!project) {
          return status(404, PROJECT_NOT_FOUND);
        }
        const deletion = await ctx.services.profileDeletion.request(
          project.id,
          params.profileId
        );
        return status(ACCEPTED, { data: deletion });
      },
      {
        clientAuth: { allow: ['root'], label: 'Manage' },
        params: zProfileDeletionParams,
        detail: {
          tags: MANAGE_TAGS,
          description:
            'Permanently delete a profile with its events, sessions and replays. Anonymous events are deleted only inside sessions that belong to the profile; other anonymous sessions on the same device are kept, because a device can be shared. Deletion runs in the background every 6 hours and cannot be undone. Events sent after the request are kept. If the person keeps using the product before the deletion has run, that day can be missing from retention and cohorts, and a session that was already under way at the request loses its session entry and its replay. A profile that is identified again before the deletion has run is removed and returns the next time it is identified.',
        },
      }
    )
    .get(
      '/manage/projects/:id/profile-deletions/:requestId',
      async ({ client, ctx, params, status }) => {
        const project = await ctx.services.project.getProjectForOrganization(
          params.id,
          client.organizationId
        );
        if (!project) {
          return status(404, PROJECT_NOT_FOUND);
        }
        const deletion = await ctx.services.profileDeletion.get(
          project.id,
          params.requestId
        );
        if (!deletion) {
          return status(404, {
            error: 'Not Found',
            message: 'Profile deletion not found',
          });
        }
        return { data: deletion };
      },
      {
        clientAuth: { allow: ['root'], label: 'Manage' },
        params: zProfileDeletionStatusParams,
        detail: {
          tags: MANAGE_TAGS,
          description:
            'Status of a profile deletion: `pending` until the next run, at most 6 hours later unless it has to be retried, `hidden` once the data is gone from every query, `done` after a second pass, at least 24 hours after the first, has caught late data.',
        },
      }
    )
);
