import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { GscCtrBenchmark } from './gsc-ctr-benchmark';

vi.mock('@/components/charts/bar-chart', () => ({
  BarChart: ({ data }: { data: { yourCtr: number | null }[] }) => (
    <output>{data[0]?.yourCtr}</output>
  ),
}));

test('a position bucket counts impressions across all qualifying pages', () => {
  const data = [
    { page: '/a', position: 1, clicks: 1, impressions: 10, ctr: 0.1 },
    { page: '/b', position: 1, clicks: 0, impressions: 90, ctr: 0 },
    { page: '/c', position: 1, clicks: 1, impressions: 1, ctr: 1 },
  ];
  const html = renderToStaticMarkup(
    <GscCtrBenchmark data={data} isLoading={false} />
  );
  expect(html).toContain('<output>1</output>');
});
