import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import {
  SSO_TRUST,
  useWorkspaceSignIn,
  workspaceProviderName,
} from '@/components/auth/sign-in-workspace';
import CopyInput from '@/components/forms/copy-input';
import { InputWithLabel, WithLabel } from '@/components/forms/input-with-label';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { Switch } from '@/components/ui/switch';
import { Widget, WidgetBody, WidgetHead } from '@/components/widget';
import { useAppContext } from '@/hooks/use-app-context';
import { useOrganizationAccess } from '@/hooks/use-organization-access';
import { handleError, useTRPC } from '@/integrations/trpc/react';
import { showConfirm } from '@/modals';

const targets = {
  oidc: 'Issuer URL',
  google: 'Workspace domain',
  github: 'GitHub organization name',
};
const options = ['oidc', 'google', 'github'] as const;
const switches = [
  ['autoRedirect', 'workspace-redirect', 'Auto-redirect from the SSO link'],
  ['requireSso', 'workspace-required', 'Require SSO'],
] as const;

export function WorkspaceSso({ organizationId }: { organizationId: string }) {
  const { auth } = useTRPC();
  const { dashboardUrl } = useAppContext();
  const owner = useOrganizationAccess(organizationId).role === 'owner';
  const input = { organizationId };
  const info = useQuery(auth.workspaceSso.queryOptions(input));
  const sso = info.data;
  const setup = owner && !sso;
  const [provider, setProvider] = useState<keyof typeof targets>('oidc');
  const oidc = provider === 'oidc';
  const { data: providers } = useQuery({
    ...auth.workspaceProviders.queryOptions(),
    enabled: setup,
  });
  const [rotate, setRotate] = useState(false);
  const signIn = useWorkspaceSignIn();
  const update = useMutation(
    auth.updateWorkspaceSso.mutationOptions({
      gcTime: 0,
      onError: handleError,
      onSuccess() {
        setRotate(false);
        update.reset();
        return info.refetch();
      },
    })
  );
  if (info.isPending || !(sso || owner)) {
    return null;
  }
  const { enabled, verified, requireSso, linked } = sso ?? {};
  const slug = encodeURIComponent(organizationId);
  const link = sso?.autoRedirect
    ? `/login?workspace=${slug}&auto=true`
    : `/${slug}`;
  const save = (change: Parameters<typeof update.mutate>[0]['change']) =>
    update.mutate({ ...input, change });
  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const target = String(fields.get('target'));
    const clientSecret = String(fields.get('clientSecret'));
    const clientId = String(fields.get('clientId'));
    if (rotate) {
      return save({ clientSecret });
    }
    if (provider === 'oidc') {
      return save({ provider, target, clientId, clientSecret });
    }
    save({ provider, target });
  }
  function disconnect() {
    showConfirm({
      title: 'Disconnect SSO for everyone?',
      text: 'This removes SSO identities and disables required SSO. Memberships and current sessions stay active.',
      onConfirm: () => save('disconnect'),
    });
  }
  const login = () =>
    signIn.mutate({ ...input, returnTo: `/${slug}/settings` });
  const status = requireSso ? 'Required' : 'Optional';
  const items = options.map((value) => ({
    value,
    label: workspaceProviderName(value),
    disabled: value !== 'oidc' && !providers?.[value],
  }));
  const canEnforce = verified || requireSso;
  const muted = 'text-muted-foreground text-sm';
  return (
    <Widget className="mt-8">
      <WidgetHead className="row items-center justify-between">
        <span className="title">Single sign-on</span>
        {sso && (
          <span className="rounded-full bg-def-200 px-2.5 py-1 font-medium text-xs">
            {enabled ? status : 'Pending verification'}
          </span>
        )}
      </WidgetHead>
      <WidgetBody className="col gap-4">
        {info.isError && <p role="alert">Unable to load sign-in settings.</p>}
        {sso && (
          <>
            <div>
              <strong>{workspaceProviderName(sso.provider)}</strong>
              <p className="break-all text-muted-foreground text-sm">
                {sso.target}
              </p>
            </div>
            {enabled ? (
              <>
                <p className={muted}>
                  Enter <strong>{organizationId}</strong> under Organization SSO
                  or share this link. New members join as viewers of all
                  projects.
                </p>
                <CopyInput
                  label="Workspace sign-in link"
                  value={new URL(link, dashboardUrl).href}
                />
              </>
            ) : (
              <p>Sign in with your owner email to activate this provider.</p>
            )}
            {enabled && owner && (
              <>
                {switches.map(([field, id, label]) => (
                  <label
                    className="row items-center gap-3 text-sm"
                    htmlFor={id}
                    key={id}
                  >
                    <Switch
                      checked={sso[field]}
                      disabled={
                        update.isPending ||
                        (field === 'requireSso' && !canEnforce)
                      }
                      id={id}
                      onCheckedChange={(value) => save({ [field]: value })}
                    />
                    {label}
                  </label>
                ))}
                <p className={muted}>
                  {canEnforce
                    ? 'Required SSO applies to owners and members every seven days. An unlinked owner can recover access only if no active owner is linked.'
                    : 'Sign in with SSO before requiring it for everyone.'}
                </p>
              </>
            )}
            {!linked && <p className={muted}>{SSO_TRUST}</p>}
            <fieldset
              className="row flex-wrap gap-2"
              disabled={update.isPending}
            >
              {!verified && (
                <Button loading={signIn.isPending} onClick={login} size="sm">
                  {enabled ? 'Sign in with SSO' : 'Verify and activate'}
                </Button>
              )}
              {linked && !requireSso && (
                <Button onClick={() => save('unlink')} variant="outline">
                  Remove my SSO sign-in
                </Button>
              )}
              {owner && sso.provider === 'oidc' && (
                <Button onClick={() => setRotate(!rotate)} variant="outline">
                  {rotate ? 'Cancel' : 'Update client secret'}
                </Button>
              )}
              {owner && (
                <Button onClick={disconnect} variant="ghost">
                  Disconnect provider
                </Button>
              )}
            </fieldset>
          </>
        )}
        {owner && !info.isError && (setup || rotate) && (
          <form className="col gap-4" onSubmit={submit}>
            {setup && (
              <>
                <p className={muted}>
                  Anyone approved by this provider can join as a viewer of all
                  projects. Existing members keep their roles.
                </p>
                <WithLabel id="sso-provider" label="Identity provider">
                  <Combobox
                    id="sso-provider"
                    items={items}
                    onChange={setProvider}
                    placeholder="Choose a provider"
                    value={provider}
                  />
                </WithLabel>
                {oidc && (
                  <CopyInput
                    label="Callback URL for your confidential client with PKCE"
                    value={providers?.callback ?? ''}
                  />
                )}
                <InputWithLabel
                  key={provider}
                  label={targets[provider]}
                  name="target"
                  required
                  type={oidc ? 'url' : 'text'}
                />
                {oidc && (
                  <InputWithLabel label="Client ID" name="clientId" required />
                )}
              </>
            )}
            {(oidc || rotate) && (
              <InputWithLabel
                autoComplete="new-password"
                label={rotate ? 'New client secret' : 'Client secret'}
                name="clientSecret"
                required
                type="password"
              />
            )}
            <Button
              className="self-start"
              loading={update.isPending}
              size="sm"
              type="submit"
            >
              {rotate ? 'Save secret' : 'Set up single sign-on'}
            </Button>
          </form>
        )}
      </WidgetBody>
    </Widget>
  );
}
