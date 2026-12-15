import { describe, expect, mock, test } from 'bun:test';
import type { ServiceDeps, Services } from '../../services';
import { createAiService } from './ai.service';

interface TokenRow {
  input_tokens: number;
  cache_read_tokens: number;
  date?: string;
}

function overviewOf(totals: TokenRow[], series: TokenRow[]) {
  const query = mock(async (input: { query: string }) => ({
    json: async () => ({
      data: input.query.includes('GROUP BY date') ? series : totals,
      meta: [],
    }),
  }));
  const deps = {
    ch: { query },
    logger: { info: () => undefined },
  } as unknown as ServiceDeps;
  return createAiService(deps, () => ({}) as Services).getOverview({
    projectId: 'project',
    range: { startDate: '2026-12-01 00:00:00', endDate: '2026-12-02 23:59:59' },
    interval: 'day',
    timezone: 'UTC',
  });
}

describe('cache hit rate', () => {
  test('divides the period totals instead of averaging the buckets', async () => {
    const { metrics, series } = await overviewOf(
      [{ input_tokens: 1000, cache_read_tokens: 140 }],
      [
        { date: '2026-12-01', input_tokens: 100, cache_read_tokens: 50 },
        { date: '2026-12-02', input_tokens: 900, cache_read_tokens: 90 },
      ]
    );
    expect(series.map((point) => point.cacheHitRate)).toEqual([50, 10]);
    expect(metrics.cacheReadTokens).toBe(140);
    expect(metrics.cacheHitRate).toBe(14);
  });

  test('is 0 without input tokens', async () => {
    const { metrics, series } = await overviewOf(
      [],
      [{ date: '2026-12-01', input_tokens: 0, cache_read_tokens: 0 }]
    );
    expect(metrics.cacheHitRate).toBe(0);
    expect(series[0]?.cacheHitRate).toBe(0);
  });
});
