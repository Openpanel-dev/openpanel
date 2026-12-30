import { useMutation } from '@tanstack/react-query';
import { forgetOnboardingKeys } from '@/hooks/use-client-secret';
import { useTRPC } from '@/integrations/trpc/react';
import { setSignedIn } from '@/utils/sign-in';

// Both logout and account deletion end the local session. A still-active
// provider session must not sign the user back in or recreate their account.
export function redirectAfterSignOut(next = '/') {
  setSignedIn(false);
  forgetOnboardingKeys();
  window.location.href = next;
}

export function useLogout(next = '/') {
  const trpc = useTRPC();
  const signOut = useMutation(
    trpc.auth.signOut.mutationOptions({
      onSuccess: () => redirectAfterSignOut(next),
    })
  );
  return signOut;
}
