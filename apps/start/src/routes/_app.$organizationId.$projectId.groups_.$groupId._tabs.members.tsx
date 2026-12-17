import {
  DEFAULT_GROUP_MEMBER_SORT,
  GROUP_MEMBER_SORT_COLUMNS,
  GROUP_MEMBER_SORT_ORDERS,
  type GroupMemberSortColumn,
} from '@openpanel/core/modules/group/group.constants';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { parseAsStringEnum, useQueryStates } from 'nuqs';
import { ProfilesTable } from '@/components/profiles/table';
import { useDataTablePagination } from '@/components/ui/data-table/data-table-hooks';
import { useSearchQueryState } from '@/hooks/use-search-query-state';
import { useTRPC } from '@/integrations/trpc/react';
import { createProjectTitle } from '@/utils/title';

const PAGE_SIZE = 50;

function isSortColumn(id: string): id is GroupMemberSortColumn {
  return (GROUP_MEMBER_SORT_COLUMNS as readonly string[]).includes(id);
}

export const Route = createFileRoute(
  '/_app/$organizationId/$projectId/groups_/$groupId/_tabs/members'
)({
  component: Component,
  head: () => ({
    meta: [{ title: createProjectTitle('Group members') }],
  }),
});

function Component() {
  const { projectId, groupId } = Route.useParams();
  const trpc = useTRPC();
  const { debouncedSearch } = useSearchQueryState();
  const { page } = useDataTablePagination(PAGE_SIZE);
  const [{ sortBy, sortOrder }, setSort] = useQueryStates(
    {
      sortBy: parseAsStringEnum([...GROUP_MEMBER_SORT_COLUMNS]).withDefault(
        DEFAULT_GROUP_MEMBER_SORT.sortBy
      ),
      sortOrder: parseAsStringEnum([...GROUP_MEMBER_SORT_ORDERS]).withDefault(
        DEFAULT_GROUP_MEMBER_SORT.sortOrder
      ),
    },
    { clearOnDefault: true, history: 'push' }
  );

  const query = useQuery({
    ...trpc.group.listProfiles.queryOptions({
      projectId,
      groupId,
      cursor: page - 1,
      take: PAGE_SIZE,
      search: debouncedSearch || undefined,
      sortBy,
      sortOrder,
    }),
    placeholderData: keepPreviousData,
  });

  return (
    <ProfilesTable
      pageSize={PAGE_SIZE}
      query={query as Parameters<typeof ProfilesTable>[0]['query']}
      sort={{
        columns: GROUP_MEMBER_SORT_COLUMNS,
        value: { id: sortBy, desc: sortOrder === 'desc' },
        onChange: (next) =>
          setSort(
            next && isSortColumn(next.id)
              ? { sortBy: next.id, sortOrder: next.desc ? 'desc' : 'asc' }
              : null
          ),
      }}
      type="profiles"
    />
  );
}
