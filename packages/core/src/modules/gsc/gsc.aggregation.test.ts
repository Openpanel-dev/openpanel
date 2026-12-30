import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createClient } from '@openpanel/db/src/clickhouse/client';
import { sql } from '@openpanel/db/src/clickhouse/sql';
import { bootstrapTestDatabases } from '../../../../../test/bootstrap-databases';
import { TEST_CLICKHOUSE_URL } from '../../../../../test/databases';
import type { ServiceDeps } from '../../services';
import {
  getGscOverview,
  getGscPages,
  getGscQueries,
  gscGetOverviewCore,
} from './gsc.service';

const ch = createClient({
  url: TEST_CLICKHOUSE_URL,
  clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
});
const deps = { ch } as unknown as ServiceDeps;
const projectId = crypto.randomUUID();
const start = '2026-01-05';
const end = '2026-01-06';
const empty = '2026-01-07';
const sources = [
  ['gsc_daily', {}],
  ['gsc_pages_daily', { page: '/example' }],
  ['gsc_queries_daily', { query: 'example' }],
] as const;

beforeAll(async () => {
  await bootstrapTestDatabases();
  for (const [table, dimension] of sources) {
    await ch.insert({
      table,
      format: 'JSONEachRow',
      values: [
        {
          date: '2026-01-04',
          clicks: 4,
          impressions: 8,
          ctr: 0.5,
          position: 1,
        },
        { date: start, clicks: 1, impressions: 10, ctr: 0.1, position: 2 },
        { date: end, clicks: 0, impressions: 90, ctr: 0, position: 8 },
        { date: empty, clicks: 0, impressions: 0, ctr: 0, position: 0 },
        {
          date: '2026-02-02',
          clicks: 2,
          impressions: 4,
          ctr: 0.5,
          position: 3,
        },
        {
          date: '2026-02-03',
          clicks: 3,
          impressions: 5,
          ctr: 0.6,
          position: 4,
        },
      ].map((row) => ({ project_id: projectId, ...dimension, ...row })),
    });
  }
}, 30_000);

afterAll(async () => {
  for (const [table] of sources) {
    await ch.command(
      sql`DELETE FROM ${sql.identifier(table)} WHERE project_id = ${sql.string(projectId)}`.toStatement()
    );
  }
  await ch.close();
});

const metrics = { clicks: 1, impressions: 100, ctr: 0.01, position: 7.4 };

test('page and query totals use the weight of each day', async () => {
  const pages = await getGscPages(deps, projectId, start, end);
  const queries = await getGscQueries(deps, projectId, start, end);
  expect(pages).toEqual([{ page: '/example', ...metrics }]);
  expect(queries).toEqual([{ query: 'example', ...metrics }]);
});

test.each([
  'day',
  'week',
  'month',
] as const)('the summary is independent of the %s bucket size', async (interval) => {
  const { data, summary } = await gscGetOverviewCore(deps, {
    projectId,
    startDate: start,
    endDate: end,
    interval,
  });
  expect(summary).toEqual({
    total_clicks: 1,
    total_impressions: 100,
    avg_ctr: 1,
    avg_position: 7.4,
  });
  if (interval !== 'day') {
    expect(data).toMatchObject([metrics]);
  }
});

test('days without impressions produce finite zero rates', async () => {
  expect(await getGscOverview(deps, projectId, empty, empty)).toEqual([
    { date: empty, clicks: 0, impressions: 0, ctr: 0, position: 0 },
  ]);
});

test.each([
  ['week', '2026-01-04'],
  ['month', '2026-01-01'],
] as const)('%s buckets include only the selected dates', async (interval, first) => {
  const rows = await getGscOverview(
    deps,
    projectId,
    start,
    '2026-02-02',
    interval
  );
  expect(rows).toEqual([
    { date: first, ...metrics },
    { date: '2026-02-01', clicks: 2, impressions: 4, ctr: 0.5, position: 3 },
  ]);
});
