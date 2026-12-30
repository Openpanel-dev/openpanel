import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { PagesInsights } from './pages-insights';

const { dates, pages, searchPages } = vi.hoisted(() => ({
  dates: { range: 'custom', startDate: '2026-03-10', endDate: '2026-03-14' },
  searchPages: vi.fn(() => ({
    data: [
      {
        page: 'https://example.com/a',
        impressions: 100,
        clicks: 5,
        ctr: 0.05,
        position: 8,
      },
    ],
  })),
  pages: vi.fn(() => ({
    data: {
      data: [
        {
          origin: 'https://example.com',
          path: '/a',
          sessions: 31,
          bounce_rate: 80,
        },
        {
          origin: 'https://example.com',
          path: '/b',
          sessions: 30,
          bounce_rate: 85,
        },
      ],
    },
  })),
}));

vi.mock('@/components/overview/useOverviewOptions', () => ({
  useOverviewOptions: () => ({ ...dates, interval: 'day' }),
}));
vi.mock('@/hooks/use-app-context', () => ({ useAppContext: () => ({}) }));
vi.mock('@/modals', () => ({ pushModal: vi.fn() }));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => options,
  keepPreviousData: vi.fn(),
  useIsFetching: () => 0,
}));
vi.mock('@/integrations/trpc/react', () => ({
  useTRPC: () => ({
    gsc: { getPages: { queryOptions: searchPages } },
    event: { pages: { queryOptions: pages } },
  }),
}));

test('uses the selected dates for both analytics and search data', () => {
  renderToStaticMarkup(<PagesInsights projectId="demo" />);
  for (const query of [pages, searchPages]) {
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining(dates),
      expect.anything()
    );
  }
});

test('allows for conversions on single-view visits with and without search data', () => {
  const html = renderToStaticMarkup(<PagesInsights projectId="demo" />);
  expect(html).toContain('80% bounce');
  expect(html).toContain('85% bounce');
  expect(
    html.match(/one page view can still include a conversion/g)
  ).toHaveLength(2);
});
