import { workspacePath } from '@openpanel/core/modules/auth/auth.constants';
import { createFileRoute, Outlet, redirect } from '@tanstack/react-router';
import { AuthShell } from '@/components/auth/auth-shell';
import { isSignedIn } from '@/utils/route-session';

export const Route = createFileRoute('/_login')({
  beforeLoad: async ({ context, location }) => {
    // After proving account ownership, finish SSO in the same login route.
    const search = new URLSearchParams(location.searchStr);
    const workspace = location.pathname === '/login' && search.get('workspace');
    if (workspace && (search.get('resume') || search.get('error'))) {
      return;
    }
    if (await isSignedIn(context)) {
      if (!workspace) {
        throw redirect({ to: '/' });
      }
      const input = { organizationId: workspace };
      const access = context.trpc.organization.myAccess.queryOptions(input);
      if (await context.queryClient.fetchQuery({ ...access, staleTime: 0 })) {
        const target = search.get('returnTo') ?? undefined;
        const href = workspacePath(context.dashboardUrl, workspace, target);
        throw redirect({ href });
      }
    }
  },
  component: AuthLayout,
});

function AuthLayout() {
  return (
    <AuthShell>
      <Outlet />
    </AuthShell>
  );
}
