import type { IServiceProfile } from '@openpanel/core';
import type { ColumnDef } from '@tanstack/react-table';
import { ProfileAvatar } from '../profile-avatar';
import { ColumnCreatedAt } from '@/components/column-created-at';
import { ProjectLink } from '@/components/links';
import { SerieIcon } from '@/components/report-chart/common/serie-icon';
import { createHeaderColumn } from '@/components/ui/data-table/data-table-helpers';
import { getProfileName } from '@/utils/getters';

const NO_SORTABLE_COLUMNS: readonly string[] = [];

// Module scope: a header created during render would remount, and close its open
// menu, every time the table renders.
const SORTABLE_HEADERS = {
  createdAt: createHeaderColumn<IServiceProfile>('First seen'),
  lastSeenAt: createHeaderColumn<IServiceProfile>('Last seen'),
};

export function useColumns(
  type: 'profiles' | 'power-users',
  sortableColumns = NO_SORTABLE_COLUMNS
) {
  const columns: ColumnDef<IServiceProfile>[] = [
    {
      accessorKey: 'name',
      header: 'Name',
      cell: ({ row }) => {
        const profile = row.original;
        return (
          <ProjectLink
            className="flex items-center gap-2 font-medium"
            params={{ profileId: profile.id }}
            title={getProfileName(profile, false)}
            to="/profiles/$profileId"
          >
            <ProfileAvatar size="sm" {...profile} />
            {getProfileName(profile)}
          </ProjectLink>
        );
      },
    },
    {
      accessorKey: 'referrer',
      header: 'Referrer',
      cell({ row }) {
        const { referrer, referrer_name } = row.original.properties;
        const ref = referrer_name || referrer;
        return (
          <div className="flex min-w-0 items-center gap-2">
            <SerieIcon name={ref} />
            <span className="truncate">{ref}</span>
          </div>
        );
      },
    },
    {
      accessorKey: 'country',
      header: 'Country',
      cell({ row }) {
        const { country, city } = row.original.properties;
        return (
          <div className="flex min-w-0 items-center gap-2">
            <SerieIcon name={country} />
            <span className="truncate">{city}</span>
          </div>
        );
      },
    },
    {
      accessorKey: 'os',
      header: 'OS',
      cell({ row }) {
        const { os } = row.original.properties;
        return (
          <div className="flex min-w-0 items-center gap-2">
            <SerieIcon name={os} />
            <span className="truncate">{os}</span>
          </div>
        );
      },
    },
    {
      accessorKey: 'browser',
      header: 'Browser',
      cell({ row }) {
        const { browser } = row.original.properties;
        return (
          <div className="flex min-w-0 items-center gap-2">
            <SerieIcon name={browser} />
            <span className="truncate">{browser}</span>
          </div>
        );
      },
    },
    {
      accessorKey: 'model',
      header: 'Model',
      cell({ row }) {
        const { model, brand } = row.original.properties;
        return (
          <div className="flex min-w-0 items-center gap-2">
            <SerieIcon name={brand} />
            <span className="truncate">
              {brand} / {model}
            </span>
          </div>
        );
      },
    },
    {
      accessorKey: 'createdAt',
      header: sortableColumns.includes('createdAt')
        ? SORTABLE_HEADERS.createdAt
        : 'First seen',
      size: ColumnCreatedAt.size,
      cell: ({ row }) => {
        const item = row.original;
        return <ColumnCreatedAt>{item.createdAt}</ColumnCreatedAt>;
      },
    },
    {
      accessorKey: 'lastSeenAt',
      header: sortableColumns.includes('lastSeenAt')
        ? SORTABLE_HEADERS.lastSeenAt
        : 'Last seen',
      size: ColumnCreatedAt.size,
      cell: ({ row }) => {
        const item = row.original;
        return <ColumnCreatedAt>{item.lastSeenAt}</ColumnCreatedAt>;
      },
    },
    {
      accessorKey: 'groups',
      header: 'Groups',
      size: 200,
      meta: {
        hidden: true,
      },
      cell({ row }) {
        const { groups } = row.original;
        if (!groups?.length) {
          return null;
        }
        return (
          <div className="flex flex-wrap gap-1">
            {groups.map((g) => (
              <ProjectLink
                className="rounded bg-muted px-1.5 py-0.5 text-xs tabular-nums hover:underline"
                key={g}
                params={{ groupId: g }}
                to="/groups/$groupId"
              >
                {g}
              </ProjectLink>
            ))}
          </div>
        );
      },
    },
  ];

  if (type === 'power-users') {
    columns.unshift({
      accessorKey: 'count',
      header: 'Events',
      cell: ({ row }) => {
        const profile = row.original;
        // @ts-expect-error
        return <div>{profile.count}</div>;
      },
    });
  }

  return columns;
}
