import { useMutation } from '@tanstack/react-query';
import { TerminalIcon } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../ui/button';
import { useTRPC } from '@/integrations/trpc/react';
import { afterLogin } from '@/utils/sign-in';

/** Only rendered when the API reports `DEV_LOGIN`, which production refuses. */
export function SignInDev({
  inviteId,
  returnTo,
}: {
  inviteId?: string;
  returnTo?: string;
}) {
  const trpc = useTRPC();
  const mutation = useMutation(
    trpc.auth.signInDev.mutationOptions({
      onSuccess(data) {
        window.location.href = afterLogin(returnTo, data.type === 'two_factor');
      },
      onError(error) {
        toast.error(error.message);
      },
    })
  );
  return (
    <Button
      className="w-full"
      icon={TerminalIcon}
      loading={mutation.isPending}
      onClick={() => mutation.mutate({ inviteId })}
      size="xl"
      variant="secondary"
    >
      Dev login
    </Button>
  );
}
