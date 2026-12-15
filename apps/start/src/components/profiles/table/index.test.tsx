// @vitest-environment jsdom

import type { Column } from '@tanstack/react-table';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NuqsTestingAdapter, type UrlUpdateEvent } from 'nuqs/adapters/testing';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ProfilesTable, type ProfilesTableSort } from './index';

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/hooks/use-app-params', () => ({
  useAppParams: () => ({ organizationId: 'org', projectId: 'proj' }),
}));
vi.mock('@/components/filters/TableFilterPills', () => ({
  TableFilterPills: () => null,
}));

// The real header opens a Radix menu, which takes seconds to position in jsdom.
vi.mock('@/components/ui/data-table/data-table-column-header', () => ({
  DataTableColumnHeader: ({
    column,
    title,
  }: {
    column: Column<unknown>;
    title: string;
  }) => (
    <button onClick={() => column.toggleSorting(false)} type="button">
      {title}
    </button>
  ),
}));

const EMPTY_QUERY = {
  data: { data: [], meta: { count: 0, pageCount: 50 } },
  isLoading: false,
  isError: false,
} as unknown as Parameters<typeof ProfilesTable>[0]['query'];

function renderTable(sort?: ProfilesTableSort) {
  const onUrlUpdate = vi.fn<(event: UrlUpdateEvent) => void>();
  render(
    <NuqsTestingAdapter onUrlUpdate={onUrlUpdate} searchParams="?page=3">
      <ProfilesTable query={EMPTY_QUERY} sort={sort} type="profiles" />
    </NuqsTestingAdapter>
  );
  return onUrlUpdate;
}

const headerButton = (name: string) =>
  screen.queryByRole('button', { name }) as HTMLElement;

afterEach(cleanup);

describe('ProfilesTable sorting', () => {
  test('shows plain headers on a page that does not sort', () => {
    renderTable();
    expect(screen.queryByText('First seen')).not.toBeNull();
    expect(headerButton('First seen')).toBeNull();
    expect(headerButton('Last seen')).toBeNull();
  });

  test('makes only the given columns sortable, and goes back to page 1', async () => {
    const onChange = vi.fn();
    const onUrlUpdate = renderTable({
      columns: ['createdAt', 'lastSeenAt'],
      value: { id: 'createdAt', desc: true },
      onChange,
    });
    expect(headerButton('First seen')).not.toBeNull();
    expect(headerButton('Name')).toBeNull();

    fireEvent.click(headerButton('Last seen'));

    expect(onChange).toHaveBeenCalledWith({ id: 'lastSeenAt', desc: false });
    await vi.waitFor(() => expect(onUrlUpdate).toHaveBeenCalled());
    expect(onUrlUpdate.mock.lastCall?.[0].searchParams.has('page')).toBe(false);
  });
});
