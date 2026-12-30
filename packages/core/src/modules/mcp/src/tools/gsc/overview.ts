import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { gscGetOverviewCore } from '../../../../gsc/gsc.service';
import {
  MAX_SERIES_POINTS,
  type McpToolDeps,
  projectIdSchema,
  resolveDateRange,
  resolveProjectId,
  table,
  withErrorHandling,
  zDateRange,
} from '../shared';

export function registerGscOverviewTools(
  server: McpServer,
  { context, deps }: McpToolDeps
) {
  server.tool(
    'gsc_get_overview',
    'Get Google Search Console performance over time: clicks, impressions, CTR, and average position, plus totals for the range. Requires GSC to be connected for the project.',
    {
      projectId: projectIdSchema(context),
      ...zDateRange,
      interval: z
        .enum(['day', 'week', 'month'])
        .default('day')
        .optional()
        .describe('Time interval for aggregation (default: day)'),
      includeSeries: z
        .boolean()
        .default(true)
        .optional()
        .describe(
          'Set false to get only the summary totals and skip the per-interval series.'
        ),
    },
    async ({
      projectId: inputProjectId,
      startDate: sd,
      endDate: ed,
      interval,
      includeSeries,
    }) =>
      withErrorHandling(deps, async () => {
        const projectId = await resolveProjectId(deps, context, inputProjectId);
        const { startDate, endDate } = resolveDateRange(sd, ed);
        const { data, summary } = await gscGetOverviewCore(deps, {
          projectId,
          startDate,
          endDate,
          interval,
        });

        if (includeSeries === false) {
          return { summary, startDate, endDate, interval: interval ?? 'day' };
        }

        // Keep the recent end of an over-long series — the summary above still
        // covers the whole range, so nothing is lost from the totals.
        const recent =
          data.length > MAX_SERIES_POINTS
            ? data.slice(data.length - MAX_SERIES_POINTS)
            : data;

        return {
          summary,
          startDate,
          endDate,
          interval: interval ?? 'day',
          ...(data.length > recent.length
            ? {
                series_note: `Showing the most recent ${recent.length} of ${data.length} intervals; \`summary\` still covers the full range. Use a coarser \`interval\` or a shorter range for full coverage.`,
              }
            : {}),
          series: table(recent, {
            limit: MAX_SERIES_POINTS,
            columns: ['date', 'clicks', 'impressions', 'ctr', 'position'],
            sortedBy: 'date',
            unit: 'intervals',
          }),
        };
      })
  );
}
