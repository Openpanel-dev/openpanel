import { redirect } from 'elysia';
import { z } from 'zod';
import { defineRoutes } from '../../http/define';
import { runWithAlsSession } from '../../shared/als-session';
import { completeSlackOAuthCallback } from './integration.service';

const slackCallbackQuery = z.object({
  code: z.string(),
  state: z.string(),
});

/** Only used to make the URL parseable when DASHBOARD_URL is not set. */
const FALLBACK_ORIGIN = 'http://localhost';

function loginErrorRedirect(dashboardUrl: string, message: string) {
  const url = new URL('/login', dashboardUrl || FALLBACK_ORIGIN);
  url.searchParams.set('error', message);
  return redirect(url.toString());
}

export const integrationRoutes = defineRoutes((app) =>
  app.get(
    '/webhook/slack',
    async ({ query, ctx }) => {
      const session = await ctx.session();
      const userId = session?.userId;
      if (!userId) {
        return loginErrorRedirect(
          ctx.config.dashboardUrl,
          'Sign in to finish connecting Slack'
        );
      }

      try {
        const { organizationId, projectId } = await runWithAlsSession(
          session.session?.id,
          () => completeSlackOAuthCallback(ctx, { ...query, userId })
        );

        // Installs started before integrations were project-scoped may lack
        // projectId; fall back to the org landing page.
        return redirect(
          projectId
            ? `${ctx.config.dashboardUrl}/${organizationId}/${projectId}/integrations/installed`
            : `${ctx.config.dashboardUrl}/${organizationId}`
        );
      } catch (error) {
        ctx.logger.error({ err: error }, 'Slack OAuth callback error');
        const message =
          error instanceof Error ? error.message : 'An error occurred';
        return loginErrorRedirect(ctx.config.dashboardUrl, message);
      }
    },
    { query: slackCallbackQuery, detail: { hide: true } }
  )
);
