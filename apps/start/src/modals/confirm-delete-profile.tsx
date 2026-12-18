import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';
import { popModal } from '.';
import { ModalContent, ModalHeader } from './Modal/Container';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { handleError, useTRPC } from '@/integrations/trpc/react';

interface Props {
  projectId: string;
  profileId: string;
  /** Name or email, else the id: what the user types to confirm. */
  personLabel: string;
}

export default function ConfirmDeleteProfile({
  projectId,
  profileId,
  personLabel,
}: Props) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [confirmation, setConfirmation] = useState('');

  const mutation = useMutation(
    trpc.profile.requestDeletion.mutationOptions({
      onError: handleError,
      onSuccess: () => {
        toast.success('Profile deletion queued', {
          description:
            'Their data up to now will be hidden within about 6 hours, and fully removed by a second pass a day later. Anything they send from now on may be kept.',
        });
        queryClient.invalidateQueries(
          trpc.profile.openDeletion.queryFilter({ projectId, profileId })
        );
        popModal('ConfirmDeleteProfile');
      },
    })
  );

  const typed = confirmation.trim();
  const canDelete = typed !== '' && typed === personLabel.trim();

  return (
    <ModalContent>
      <ModalHeader
        text={`${personLabel} will be permanently deleted, together with all of their events, sessions and session replays up to now. Anything they send after this may be kept. This cannot be undone.`}
        title="Delete profile"
      />
      <div className="col gap-2">
        <label className="font-medium text-sm" htmlFor="confirm-profile">
          Type <span className="break-all font-bold">{personLabel}</span> to
          confirm
        </label>
        <Input
          autoComplete="off"
          autoFocus
          id="confirm-profile"
          onChange={(event) => setConfirmation(event.target.value)}
          placeholder={personLabel}
          value={confirmation}
        />
      </div>
      <DialogFooter>
        <Button onClick={() => popModal()} variant="secondary">
          Cancel
        </Button>
        <Button
          disabled={!canDelete}
          loading={mutation.isPending}
          onClick={() => mutation.mutate({ projectId, profileId })}
          variant="destructive"
        >
          Delete profile
        </Button>
      </DialogFooter>
    </ModalContent>
  );
}
