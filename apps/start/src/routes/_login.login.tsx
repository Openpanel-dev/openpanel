import {
  workspacePath,
  zWorkspace,
} from '@openpanel/core/modules/auth/auth.constants';
import { useSuspenseQuery } from '@tanstack/react-query';
import {
  createFileRoute,
  useLocation,
  useRouter,
} from '@tanstack/react-router';
import { AlertCircle, Building2Icon } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { z } from 'zod';
import { AuthHeading } from '@/components/auth/auth-shell';
import { Or } from '@/components/auth/or';
import { SignInDev } from '@/components/auth/sign-in-dev';
import { SignInEmailForm } from '@/components/auth/sign-in-email-form';
import { SignInOAuth } from '@/components/auth/sign-in-oauth';
import {
  SSO_TRUST,
  useWorkspaceSignIn,
  workspaceProviderName,
} from '@/components/auth/sign-in-workspace';
import { InputWithLabel } from '@/components/forms/input-with-label';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button, LinkButton } from '@/components/ui/button';
import { useAppContext } from '@/hooks/use-app-context';
import { useCookieStore } from '@/hooks/use-cookie-store';
import { useLogout } from '@/hooks/use-logout';
import { useTRPC } from '@/integrations/trpc/react';
import { trackFunnel } from '@/utils/funnel-tracking';
import { beginAutoLogin } from '@/utils/sign-in';
import { createTitle, PAGE_TITLES } from '@/utils/title';

// Fallback messages for social and workspace sign-in callbacks.
const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  email_failed:
    'We could not send your verification code. Contact your workspace owner.',
  rejected:
    'We could not verify your SSO sign-in. Try again or contact your workspace owner.',
  registration:
    'Registration is closed. Ask your workspace owner for an invitation.',
  mismatch:
    'Your OpenPanel account and SSO identity do not match. Use the same email for both.',
  account_not_linked:
    'Please sign in using your original authentication method',
  state_mismatch:
    'The sign-in took too long or was opened in another tab. Try again.',
  email_not_found: 'Your provider did not share a verified email address',
  unable_to_get_user_info:
    'We could not get a verified email address from your provider. Verify your email with Google or GitHub and try again.',
};

function signInErrorMessage(error: string, description?: string): string {
  return (
    description || OAUTH_ERROR_MESSAGES[error] || error.replaceAll('_', ' ')
  );
}

const handle = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{32}$/)
  .optional()
  .catch(undefined);
export const Route = createFileRoute('/_login/login')({
  component: LoginPage,
  head: () => ({
    meta: [
      { title: createTitle(PAGE_TITLES.LOGIN) },
      { name: 'robots', content: 'noindex, follow' },
    ],
  }),
  validateSearch: z.object({
    locate: z.boolean().optional(),
    confirmEmail: z.boolean().optional().catch(undefined),
    auto: z.boolean().optional().catch(undefined),
    join: handle,
    resume: handle,
    error: z.string().optional(),
    error_description: z.string().optional(),
    correlationId: z.string().optional(),
    inviteId: z.string().optional(),
    returnTo: z.string().optional(),
    workspace: zWorkspace.shape.organizationId.optional().catch(undefined),
  }),

  loaderDeps: ({ search: { inviteId, workspace } }) => ({
    inviteId,
    workspace,
  }),
  loader: async ({ context, deps }) => {
    const input = { organizationId: deps.workspace ?? '' };
    const options = context.trpc.auth.workspaceSso.queryOptions(input);
    const [sso] = await Promise.all([
      deps.workspace
        ? context.queryClient.fetchQuery(options).catch(() => null)
        : null,
      context.queryClient.ensureQueryData(
        context.trpc.auth.providers.queryOptions()
      ),
      context.queryClient.ensureQueryData(
        context.trpc.auth.registrationAllowed.queryOptions({
          inviteId: deps.inviteId,
        })
      ),
    ]);
    return { sso };
  },
});

function LoginPage() {
  const {
    error,
    error_description: errorDescription,
    correlationId,
    inviteId,
    workspace,
    resume,
    join,
    auto,
    returnTo: requested,
    confirmEmail,
    locate,
  } = Route.useSearch();
  const { sso } = Route.useLoaderData();
  const { session } = Route.useRouteContext();
  const { dashboardUrl } = useAppContext();
  const hash = useLocation({ select: (loc) => loc.hash });
  const target = workspace
    ? workspacePath(dashboardUrl, workspace, requested)
    : requested;
  const signedIn = !!session?.user;
  const verifying = !signedIn && workspace && resume;
  const fragment = hash && !target?.includes('#') ? `#${hash}` : '';
  const returnTo = verifying
    ? `/login?workspace=${encodeURIComponent(workspace)}&resume=${resume}`
    : target && target + fragment;
  const navigate = Route.useNavigate();
  const router = useRouter();
  const logout = useLogout(
    signedIn && workspace
      ? router.buildLocation({
          to: '/login',
          search: { workspace, inviteId, returnTo },
        }).href
      : '/'
  );
  const { mutate, isPending, isError } = useWorkspaceSignIn();
  const attempted = useRef(false);

  const needsConsent = signedIn && !sso?.linked;
  const finish = signedIn && !error && resume;
  const start =
    auto && sso?.autoRedirect && !error && !needsConsent && !resume && !join;
  useEffect(() => {
    if (!workspace || attempted.current) {
      return;
    }
    if (finish) {
      mutate({ organizationId: workspace, state: finish, signup: false });
    } else if (start && beginAutoLogin()) {
      mutate({ organizationId: workspace, inviteId, returnTo });
    } else {
      return;
    }
    attempted.current = true;
  }, [workspace, finish, start, mutate, inviteId, returnTo]);
  const trpc = useTRPC();
  const { data: providers } = useSuspenseQuery(
    trpc.auth.providers.queryOptions()
  );
  const { data: registrationAllowed } = useSuspenseQuery(
    trpc.auth.registrationAllowed.queryOptions({ inviteId })
  );
  const hasOAuthProviders = providers.google || providers.github;
  const [lastProvider] = useCookieStore<null | string>(
    'last-auth-provider',
    null
  );
  useEffect(() => {
    trackFunnel('auth_page_viewed', {
      page: 'login',
      hasInvite: Boolean(inviteId),
      hadError: Boolean(error),
      google: providers.google,
      github: providers.github,
      lastProvider,
    });
  }, [inviteId, error, providers.google, providers.github, lastProvider]);

  const proof = !error && workspace && (join ?? (confirmEmail && resume));
  const name = sso?.name ?? workspace;

  const lookup = locate && !sso;
  if (lookup || (proof && !signedIn)) {
    const confirm = join ? 'Create account and join' : 'Confirm and sign in';
    const title = confirmEmail ? 'Check your email' : `Join ${name}`;
    const action = join
      ? `create your account and join ${name}`
      : `let ${name}’s provider sign you into your OpenPanel account`;
    const description = confirmEmail
      ? `Enter the eight-digit code we emailed you to ${action}. It expires in five minutes.`
      : 'Create your account with SSO. You won’t need an OpenPanel password.';
    const lookupError = workspace
      ? 'Could not find SSO for this workspace. Check the slug.'
      : undefined;
    function submit(event: React.FormEvent<HTMLFormElement>) {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const value = String(fields.get('value') ?? '').trim();
      if (lookup) {
        if (value) {
          navigate({ search: { workspace: value, inviteId, locate: true } });
        }
      } else if (workspace && proof) {
        mutate({
          organizationId: workspace,
          state: proof,
          signup: !!join,
          code: value || undefined,
        });
      }
    }
    const back = { workspace: lookup ? undefined : workspace, inviteId };
    const reset = () => navigate({ search: back });
    return (
      <form className="col gap-5" key={title} onSubmit={submit}>
        {lookup ? (
          <AuthHeading
            description="Enter the organization slug from your workspace URL."
            title="Organization SSO"
          />
        ) : (
          <AuthHeading description={description} title={title} />
        )}
        {(lookup || confirmEmail) && (
          <InputWithLabel
            autoCapitalize="none"
            autoComplete={lookup ? 'off' : 'one-time-code'}
            autoFocus
            error={lookup ? lookupError : undefined}
            inputMode={lookup ? 'text' : 'numeric'}
            label={lookup ? 'Organization slug' : 'Verification code'}
            maxLength={lookup ? 128 : 8}
            name="value"
            pattern={lookup ? undefined : '[0-9]{8}'}
            required
          />
        )}
        {isError ? (
          <p role="alert">Start SSO again or reopen your invitation.</p>
        ) : (
          <Button loading={isPending} size="xl" type="submit">
            {lookup ? 'Locate' : confirm}
          </Button>
        )}
        <Button onClick={reset} type="button" variant="ghost">
          Back to sign in
        </Button>
      </form>
    );
  }
  if (finish && workspace && !isError) {
    return <p role="status">Finishing sign-in…</p>;
  }
  const startSso = () =>
    workspace && mutate({ organizationId: workspace, inviteId, returnTo });
  const card = workspace && sso && !verifying && (
    <div className="row items-center gap-3 rounded-xl border border-def-300 p-4">
      <span
        aria-hidden="true"
        className="grid size-10 shrink-0 place-items-center rounded-lg bg-highlight font-semibold text-white"
      >
        {sso.name.slice(0, 1).toUpperCase()}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate font-semibold">{sso.name}</p>
        <p className="text-muted-foreground text-sm">
          Sign in with {workspaceProviderName(sso.provider)}
        </p>
      </div>
      <Button loading={isPending} onClick={startSso} variant="outline">
        SSO
      </Button>
    </div>
  );
  const ssoOnly = card && sso?.requireSso;
  const failed = error || (finish && isError);
  let description: React.ReactNode = 'Sign in to your OpenPanel account.';
  if (verifying) {
    description = `Sign in once to let ${name}’s provider sign you into your OpenPanel account across workspaces.`;
  } else if (ssoOnly) {
    description = 'This workspace requires single sign-on.';
  } else if (signedIn) {
    description = card
      ? `Use SSO to join ${name} or sign in with another account.`
      : 'Sign in with an account that has access to this workspace.';
  }
  if (session?.user) {
    description = (
      <span className="break-words">
        Signed in as {session.user.email}. {description}
      </span>
    );
  }
  const signUpHref = inviteId
    ? `/onboarding?inviteId=${encodeURIComponent(inviteId)}`
    : '/onboarding';

  return (
    <div className="col w-full gap-8">
      <AuthHeading
        description={description}
        title={verifying ? 'Verify your OpenPanel account' : 'Welcome back'}
      />

      {failed && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Could not sign you in</AlertTitle>
          <AlertDescription>
            <p>
              {error
                ? signInErrorMessage(error, errorDescription)
                : 'Could not finish SSO. Try again with the matching OpenPanel account.'}
            </p>
            {correlationId && (
              <p className="mt-2">
                Reference: {correlationId}.{' '}
                <a
                  className="font-medium underline"
                  href={`mailto:hello@openpanel.dev?subject=${encodeURIComponent(`Login Issue - Correlation ID: ${correlationId}`)}`}
                >
                  Email us
                </a>{' '}
                and we will sort it out.
              </p>
            )}
          </AlertDescription>
        </Alert>
      )}

      {(card || hasOAuthProviders) && (
        <div className="col gap-3">
          {!ssoOnly &&
            (['google', 'github'] as const).map(
              (provider) =>
                providers[provider] && (
                  <SignInOAuth
                    inviteId={inviteId}
                    isLastUsed={lastProvider === provider}
                    key={provider}
                    provider={provider}
                    returnTo={returnTo}
                    type="sign-in"
                    workspace={workspace}
                  />
                )
            )}
          {card}
          {card && needsConsent && (
            <p className="text-muted-foreground text-sm">{SSO_TRUST}</p>
          )}
        </div>
      )}
      {!ssoOnly && (
        <>
          {(hasOAuthProviders || card) && <Or>or continue with email</Or>}
          <SignInEmailForm
            inviteId={inviteId}
            isLastUsed={lastProvider === 'email'}
            returnTo={returnTo}
          />
        </>
      )}

      {!(verifying || sso || signedIn) && (
        <Button
          onClick={() => navigate({ search: { inviteId, locate: true } })}
          size="xl"
          variant="outline"
        >
          <Building2Icon size={18} /> Organization SSO
        </Button>
      )}
      {!ssoOnly && providers.devLogin && (
        <>
          <Or>local development</Or>
          <SignInDev inviteId={inviteId} returnTo={returnTo} />
        </>
      )}

      {signedIn && (
        <div className="row justify-center gap-3">
          <LinkButton to="/" variant="link">
            Back to OpenPanel
          </LinkButton>
          <Button
            loading={logout.isPending}
            onClick={() => logout.mutate()}
            variant="link"
          >
            Sign out
          </Button>
        </div>
      )}
      {ssoOnly && !signedIn && (
        <LinkButton to="/login" variant="ghost">
          Back to sign in
        </LinkButton>
      )}
      {registrationAllowed && !(verifying || signedIn || ssoOnly) && (
        <p className="text-center text-muted-foreground text-sm">
          New to OpenPanel?{' '}
          <a
            className="font-medium text-foreground underline"
            href={signUpHref}
          >
            Create an account
          </a>
        </p>
      )}
    </div>
  );
}
