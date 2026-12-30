import type {
  zCompleteSso,
  zStartSso,
} from '@openpanel/core/modules/auth/auth.constants';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { z } from 'zod';
import { unwrap, useAuthClient } from '@/integrations/auth/client';
export const SSO_TRUST =
  'Only continue if you trust this provider to sign you into your OpenPanel account across workspaces.';

export function useWorkspaceSignIn() {
  const client = useAuthClient();
  return useMutation({
    mutationFn: (body: z.infer<typeof zStartSso | typeof zCompleteSso>) =>
      unwrap(
        client.$fetch<{ url: string }>(
          'state' in body ? '/workspace-sso/complete' : '/sign-in/workspace',
          { method: 'POST', body }
        )
      ),
    onError: () =>
      toast.error('Could not complete single sign-on. Please try again.'),
    // Back should not resubmit an SSO callback or a single-use proof.
    onSuccess: ({ url }) => window.location.replace(url),
  });
}

export function workspaceProviderName(provider: string) {
  if (provider === 'google') {
    return 'Google Workspace';
  }
  return provider === 'github' ? 'GitHub' : 'OpenID Connect';
}
