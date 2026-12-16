import { describe, expect, it } from 'vitest';
import { metricReportDraft } from './ai-report-draft';

const scope = {
  projectId: 'project',
  range: '30d' as const,
  interval: 'day' as const,
  filters: { models: ['gpt-5-mini'] },
};

describe('metricReportDraft', () => {
  it('sums the cached tokens under the page filters', () => {
    const draft = metricReportDraft(scope, {
      metric: 'cacheReadTokens',
      name: 'AI cached tokens',
    });
    expect(draft).toMatchObject({
      metric: 'sum',
      series: [
        {
          name: 'ai_generation',
          segment: 'property_sum',
          property: 'properties.ai_cache_read_tokens',
          filters: [
            {
              name: 'properties.ai_model',
              operator: 'is',
              value: ['gpt-5-mini'],
            },
          ],
        },
      ],
    });
  });

  it.each([
    { groupId: 'team_a' },
    { search: 'refund' },
  ])('offers no cached tokens report under %o, which a report cannot filter by', (filters) => {
    expect(
      metricReportDraft(
        { ...scope, filters },
        { metric: 'cacheReadTokens', name: 'AI cached tokens' }
      )
    ).toBeNull();
  });

  it('offers no report for the cache hit rate', () => {
    expect(
      metricReportDraft(scope, {
        metric: 'cacheHitRate',
        name: 'AI cache hit rate',
      })
    ).toBeNull();
  });
});
