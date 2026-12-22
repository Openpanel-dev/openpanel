/**
 * Conversion breakdowns against a hand-built dataset: three referrers each
 * convert on each of three days, one conversion per session.
 *
 * The statement orders rows by day, then breakdown, so a limit is reached on
 * the first day and every later day's rows arrive after it.
 *
 * The three days before hold only `beta`, `gamma` and `omega`, each on its own
 * days, so pairing the periods by position pairs the wrong ones.
 */

import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import { createClient } from '@openpanel/db/src/clickhouse/client';
import { TEST_CLICKHOUSE_URL } from '../../../../../test/databases';
import type { IReportInput } from '../report/report.constants';
import type { ConversionChartInput } from './conversion.service';

const PROJECT_ID = 'test-conversion-breakdown';
const ORG_ID = 'test-conversion-breakdown-org';
const DAYS = ['2024-03-04', '2024-03-05', '2024-03-06'];
const REFERRERS = ['alpha', 'beta', 'gamma'];
const PREVIOUS_LANDINGS = [
  { referrer: 'omega', day: '2024-03-01', converts: false },
  { referrer: 'beta', day: '2024-03-02', converts: true },
  { referrer: 'gamma', day: '2024-03-01', converts: true },
  { referrer: 'gamma', day: '2024-03-03', converts: true },
];

const actualRedis = await import('@openpanel/redis');
mock.module('@openpanel/redis', () => ({
  ...actualRedis,
  getCache: async <T>(_key: string, _ttl: number, fn: () => Promise<T>) => fn(),
}));

const input = (limit?: number): ConversionChartInput => ({
  projectId: PROJECT_ID,
  interval: 'day',
  series: [
    { type: 'event', id: 'A', name: 'landing', segment: 'event', filters: [] },
    { type: 'event', id: 'B', name: 'signup', segment: 'event', filters: [] },
  ],
  breakdowns: [{ id: 'b', name: 'referrer_name' }],
  startDate: '2024-03-04 00:00:00',
  endDate: '2024-03-06 23:59:59',
  options: { type: 'funnel', funnelGroup: 'session_id', funnelWindow: 24 },
  limit,
  timezone: 'UTC',
});

const chartInput = (overrides: Partial<IReportInput> = {}): IReportInput => {
  const { timezone, ...chart } = input();
  return {
    ...chart,
    chartType: 'conversion',
    range: 'custom',
    metric: 'sum',
    previous: true,
    ...overrides,
  };
};

let getConversionChart: (
  chart: IReportInput
) => ReturnType<typeof import('./chart.service').getConversionChart>;
let getConversion: (
  chart: ConversionChartInput
) => ReturnType<typeof import('./conversion.service').getConversion>;

async function deleteEvents(client: ReturnType<typeof createClient>) {
  await client.command({
    query: `DELETE FROM events WHERE project_id = '${PROJECT_ID}'`,
  });
}

beforeAll(async () => {
  const { bootstrapTestDatabases } = await import(
    '../../../../../test/bootstrap-databases'
  );
  await bootstrapTestDatabases();
  const fixtures = await import('../../../../../test/fixtures');
  await fixtures.setupPostgresFixtures(PROJECT_ID, ORG_ID);
  const { testServiceDeps } = await import('../../../test/service-deps');
  const conversion = await import('./conversion.service');
  const chartService = await import('./chart.service');
  const deps = await testServiceDeps();
  getConversionChart = (chart) => chartService.getConversionChart(deps, chart);
  getConversion = (chart) => conversion.getConversion(deps, chart);

  const currentLandings = DAYS.flatMap((day) =>
    REFERRERS.map((referrer) => ({ referrer, day, converts: true }))
  );
  const events = [...PREVIOUS_LANDINGS, ...currentLandings].flatMap(
    ({ referrer, day, converts }) =>
      (converts ? ['landing', 'signup'] : ['landing']).map((name, minute) =>
        fixtures.buildEvent(
          new Date(),
          PROJECT_ID,
          crypto.randomUUID(),
          name,
          `profile-${referrer}-${day}`,
          `session-${referrer}-${day}`,
          0,
          0,
          {
            created_at: `${day} 10:0${minute}:00`,
            referrer_name: referrer,
          }
        )
      )
  );
  const client = createClient({ url: TEST_CLICKHOUSE_URL });
  await deleteEvents(client);
  await client.insert({
    table: 'events',
    values: events,
    format: 'JSONEachRow',
  });
  await client.close();
}, 30_000);

afterAll(async () => {
  const client = createClient({ url: TEST_CLICKHOUSE_URL });
  await deleteEvents(client);
  await client.close();
  const fixtures = await import('../../../../../test/fixtures');
  await fixtures.teardownPostgresFixtures(PROJECT_ID, ORG_ID);
});

describe('getConversion breakdown limit', () => {
  it('keeps every day of a series once the limit is reached', async () => {
    const series = await getConversion(input(2));

    expect(series.map((serie) => serie.id)).toEqual(['alpha', 'beta']);
    for (const serie of series) {
      expect(serie.data.map((point) => point.date.slice(0, 10))).toEqual(DAYS);
      expect(serie.data.map((point) => Number(point.conversions))).toEqual([
        1, 1, 1,
      ]);
    }
  });

  it('returns every series when the limit is above their count', async () => {
    const limited = await getConversion(input(REFERRERS.length));
    const unlimited = await getConversion(input());

    expect(limited.map((serie) => serie.id)).toEqual(REFERRERS);
    expect(unlimited.map((serie) => serie.id)).toEqual(REFERRERS);
    expect(limited).toEqual(unlimited);
  });
});

describe('getConversionChart', () => {
  const previousRates = (
    chart: Awaited<ReturnType<typeof getConversionChart>>
  ) =>
    Object.fromEntries(
      chart.current.map((serie) => [
        serie.id,
        serie.data.map((point) => point.previousRate),
      ])
    );

  it('compares a breakdown with its own previous days, or with none', async () => {
    const chart = await getConversionChart(chartInput());

    expect(previousRates(chart)).toEqual({
      alpha: [undefined, undefined, undefined],
      beta: [0, 100, 0],
      gamma: [100, 0, 100],
    });
  });

  it('finds the previous period of a breakdown the limit would have dropped', async () => {
    const chart = await getConversionChart(chartInput({ limit: 2 }));

    // `gamma` and `omega` come first in the previous period.
    expect(previousRates(chart).beta).toEqual([0, 100, 0]);
    expect(chart.previous).toHaveLength(2);
    expect(chart.previous?.map((serie) => serie.id)).toContain('beta');
  });

  it('counts every breakdown in the totals, whatever the limit', async () => {
    const limited = await getConversionChart(chartInput({ limit: 1 }));
    const unlimited = await getConversionChart(chartInput());

    expect(limited.current).toHaveLength(1);
    expect(limited.totals).toEqual({
      current: { total: 9, conversions: 9 },
      previous: { total: 4, conversions: 3 },
    });
    expect(unlimited.totals).toEqual(limited.totals);
  });

  it('has no previous values when the report does not compare', async () => {
    const chart = await getConversionChart(chartInput({ previous: false }));

    expect(chart.previous).toBeNull();
    expect(chart.totals.previous).toBeNull();
    expect(previousRates(chart).beta).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});
