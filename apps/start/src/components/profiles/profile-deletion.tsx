import type { IServiceProfile } from '@openpanel/core';
import { useQuery } from '@tanstack/react-query';
import { TrashIcon } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { useOrganizationAccess } from '@/hooks/use-organization-access';
import { useTRPC } from '@/integrations/trpc/react';
import { pushModal } from '@/modals';
import { formatDateTime } from '@/utils/date';

interface Props {
  organizationId: string;
  projectId: string;
  profileId: string;
  profile: IServiceProfile | null | undefined;
}

function getPersonLabel(
  profile: IServiceProfile | null | undefined,
  profileId: string
) {
  const name = [profile?.firstName, profile?.lastName]
    .filter(Boolean)
    .join(' ');
  return name || profile?.email || profileId;
}

export function DeleteProfileButton({
  organizationId,
  projectId,
  profileId,
  profile,
}: Props) {
  const { isAdmin } = useOrganizationAccess(organizationId);
  if (!isAdmin) {
    return null;
  }

  return (
    <Button
      icon={TrashIcon}
      onClick={() =>
        pushModal('ConfirmDeleteProfile', {
          projectId,
          profileId,
          personLabel: getPersonLabel(profile, profileId),
        })
      }
      variant="outline"
    >
      Delete profile
    </Button>
  );
}

export function ProfileDeletionStatus({
  projectId,
  profileId,
}: Pick<Props, 'projectId' | 'profileId'>) {
  const trpc = useTRPC();
  const { data: deletion } = useQuery(
    trpc.profile.openDeletion.queryOptions({ projectId, profileId })
  );
  if (!deletion) {
    return null;
  }

  const requestedAt = formatDateTime(new Date(deletion.requestedAt));
  if (deletion.status === 'hidden') {
    return (
      <Alert className="mb-6" variant="destructive">
        <AlertTitle>Profile deleted</AlertTitle>
        <AlertDescription>
          Deletion was requested on {requestedAt}. The profile and its data are
          hidden from every report. A second pass removes anything that arrived
          late, about a day after the first.
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <Alert className="mb-6" variant="destructive">
      <AlertTitle>Profile deletion queued</AlertTitle>
      <AlertDescription>
        Deletion was requested on {requestedAt}. The profile, its events,
        sessions and session replays will be hidden within about 6 hours, and
        fully removed by a second pass a day later.
      </AlertDescription>
    </Alert>
  );
}
