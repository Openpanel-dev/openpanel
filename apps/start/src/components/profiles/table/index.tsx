import type { IServiceProfile } from '@openpanel/core';
import type { UseQueryResult } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import type {
  ColumnSort,
  PaginationState,
  SortingState,
  Table,
  Updater,
} from '@tanstack/react-table';
import { getCoreRowModel, useReactTable } from '@tanstack/react-table';
import { memo, useCallback } from 'react';
import { useColumns } from './columns';
import { TableFilterPills } from '@/components/filters/TableFilterPills';
import { DataTable } from '@/components/ui/data-table/data-table';
import {
  useDataTableColumnVisibility,
  useDataTablePagination,
} from '@/components/ui/data-table/data-table-hooks';
import {
  AnimatedSearchInput,
  DataTableToolbarContainer,
} from '@/components/ui/data-table/data-table-toolbar';
import { DataTableViewOptions } from '@/components/ui/data-table/data-table-view-options';
import { useAppParams } from '@/hooks/use-app-params';
import { useSearchQueryState } from '@/hooks/use-search-query-state';
import type { RouterOutputs } from '@/trpc/client';
import { arePropsEqual } from '@/utils/are-props-equal';

const PAGE_SIZE = 50;

export interface ProfilesTableSort {
  columns: readonly string[];
  value: ColumnSort;
  /** `null` goes back to the default order. */
  onChange: (next: ColumnSort | null) => void;
}

interface Props {
  query: UseQueryResult<RouterOutputs['profile']['list'], unknown>;
  type: 'profiles' | 'power-users';
  pageSize?: number;
  /** Only for a query that sorts server-side; without it no header is sortable. */
  sort?: ProfilesTableSort;
}

const LOADING_DATA = [{}, {}, {}, {}, {}, {}, {}, {}, {}] as IServiceProfile[];

export const ProfilesTable = memo(
  ({ type, query, pageSize = PAGE_SIZE, sort }: Props) => {
    const { data, isLoading, isError } = query;
    const columns = useColumns(type, sort?.columns);
    const sorting: SortingState = sort ? [sort.value] : [];
    const navigate = useNavigate();
    const { organizationId, projectId } = useAppParams();

    const handleRowClick = useCallback(
      (row: any) => {
        navigate({
          to: '/$organizationId/$projectId/profiles/$profileId',
          params: {
            organizationId,
            projectId,
            profileId: row.original.id,
          },
        });
      },
      [navigate, organizationId, projectId]
    );

    const { setPage, state: pagination } = useDataTablePagination(pageSize);
    const {
      columnVisibility,
      setColumnVisibility,
      columnOrder,
      setColumnOrder,
    } = useDataTableColumnVisibility(columns, 'profiles');

    const table = useReactTable({
      data: isLoading ? LOADING_DATA : (data?.data ?? []),
      getCoreRowModel: getCoreRowModel(),
      manualPagination: true,
      manualFiltering: true,
      manualSorting: true,
      enableSorting: sort !== undefined,
      columns,
      rowCount: data?.meta.count,
      pageCount: Math.ceil(
        (data?.meta.count || 0) / (pagination.pageSize || 1)
      ),
      filterFns: {
        isWithinRange: () => true,
      },
      state: {
        pagination,
        sorting,
        columnVisibility,
        columnOrder,
      },
      onColumnVisibilityChange: setColumnVisibility,
      onColumnOrderChange: setColumnOrder,
      onPaginationChange: (updaterOrValue: Updater<PaginationState>) => {
        const nextPagination =
          typeof updaterOrValue === 'function'
            ? updaterOrValue(pagination)
            : updaterOrValue;
        setPage(nextPagination.pageIndex + 1);
      },
      onSortingChange: (updater: Updater<SortingState>) => {
        const [next] =
          typeof updater === 'function' ? updater(sorting) : updater;
        sort?.onChange(next ?? null);
        setPage(1);
      },
      getRowId: (row, index) => row.id ?? `loading-${index}`,
    });

    return (
      <>
        <ProfileTableToolbar table={table} />
        <DataTable
          empty={{
            title: 'No profiles',
            description: "Looks like you haven't identified any profiles yet.",
          }}
          error={isError}
          loading={isLoading}
          onRowClick={handleRowClick}
          table={table}
        />
      </>
    );
  },
  arePropsEqual([
    'query.isLoading',
    'query.isError',
    'query.data',
    'type',
    'pageSize',
    'sort.value',
  ])
);

function ProfileTableToolbar({ table }: { table: Table<IServiceProfile> }) {
  const { search, setSearch } = useSearchQueryState();

  return (
    <DataTableToolbarContainer>
      <div className="flex flex-1 flex-wrap items-center gap-2">
        <AnimatedSearchInput
          onChange={setSearch}
          placeholder="Search profiles"
          value={search}
        />
        <TableFilterPills
          categories={['profile', 'group', 'cohort']}
          title="Profile filters"
          urlKey="f"
        />
      </div>
      <DataTableViewOptions table={table} />
    </DataTableToolbarContainer>
  );
}
