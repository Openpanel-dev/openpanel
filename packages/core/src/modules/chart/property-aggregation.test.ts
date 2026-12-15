/**
 * Aggregations over array properties (`cores.*.usage`), and the property
 * pickers of a saved custom event, against seeded events.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createClient } from '@openpanel/db/src/clickhouse/client';
import { TEST_CLICKHOUSE_URL } from '../../../../../test/databases';
import type {
  IChartEventItem,
  IChartEventSegment,
  IPerUserAggregation,
  IReportInput,
} from '../report/report.constants';

const PROJECT_ID = 'test-property-aggregation';
const OTHER_PROJECT_ID = 'test-property-aggregation-other';
const ORG_ID = 'test-property-aggregation-org';
const CORE_USAGE = 'properties.cores.*.usage';
const SNAPSHOT = 'Server snapshot';
const DISK_SNAPSHOT = 'Disk snapshot';
const DAY_MS = 24 * 60 * 60 * 1000;

const clickhouseDate = (daysAgo: number) =>
  new Date(Date.now() - daysAgo * DAY_MS)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');

/** Numeric `cores` elements: 10, 20, 30, 40, 100, with events of uneven length. */
const EVENTS: [
  name: string,
  user: string,
  properties: Record<string, string>,
][] = [
  [SNAPSHOT, 'a', { cpu: '10', 'cores.0.usage': '10', 'cores.1.usage': '20' }],
  [SNAPSHOT, 'a', { cpu: '20', 'cores.0.usage': '30' }],
  [
    SNAPSHOT,
    'b',
    {
      cpu: '60',
      'cores.0.usage': '40',
      'cores.1.usage': 'n/a',
      'cores.2.usage': '100',
      'cores.3.usage': 'nan',
    },
  ],
  [SNAPSHOT, 'c', { cpu: 'idle', 'cores.0.usage': 'inf' }],
  [SNAPSHOT, 'd', { cpu: '5' }],
  [DISK_SNAPSHOT, 'a', { disk_free: '77' }],
  ['Unrelated', 'a', { unrelated: '1' }],
];

type EventSeriesItem = Extract<IChartEventItem, { type: 'event' }>;

const series = (overrides: Partial<EventSeriesItem>): EventSeriesItem => ({
  type: 'event',
  id: 'A',
  name: SNAPSHOT,
  segment: 'event',
  filters: [],
  ...overrides,
});

const report = (
  item: EventSeriesItem,
  chartType: IReportInput['chartType'] = 'linear'
): IReportInput => ({
  projectId: PROJECT_ID,
  chartType,
  interval: 'month',
  series: [item],
  breakdowns: [],
  range: 'custom',
  startDate: clickhouseDate(2),
  endDate: clickhouseDate(0),
  previous: false,
  metric: 'sum',
});

let service: ReturnType<typeof import('./chart.service').createChartService>;
let customEventId: string;

async function withClient<T>(
  run: (client: ReturnType<typeof createClient>) => Promise<T>
): Promise<T> {
  const client = createClient({ url: TEST_CLICKHOUSE_URL });
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

async function deleteEvents(): Promise<void> {
  await withClient((client) =>
    client.command({
      query: `DELETE FROM events WHERE project_id = '${PROJECT_ID}'`,
    })
  );
}

beforeAll(async () => {
  const { bootstrapTestDatabases } = await import(
    '../../../../../test/bootstrap-databases'
  );
  await bootstrapTestDatabases();
  const fixtures = await import('../../../../../test/fixtures');
  await fixtures.setupPostgresFixtures(PROJECT_ID, ORG_ID);
  const { testServiceDeps, testServices } = await import(
    '../../../test/service-deps'
  );
  const { createChartService } = await import('./chart.service');
  const deps = await testServiceDeps();
  service = createChartService(deps, testServices());

  const { createCustomEventService } = await import(
    '../custom-event/custom-event.service'
  );
  // Through the service: it clears the cached list an earlier run left behind.
  const customEvent = await createCustomEventService(
    deps,
    testServices()
  ).create({
    projectId: PROJECT_ID,
    name: 'All snapshots',
    items: [
      { name: SNAPSHOT, filters: [] },
      { name: DISK_SNAPSHOT, filters: [] },
    ],
  });
  customEventId = customEvent.id;

  await deleteEvents();
  await withClient((client) =>
    client.insert({
      table: 'events',
      values: EVENTS.map(([name, user, properties]) =>
        fixtures.buildEvent(
          new Date(),
          PROJECT_ID,
          crypto.randomUUID(),
          name,
          `profile-${user}`,
          `session-${user}`,
          0,
          0,
          { created_at: clickhouseDate(1), properties, country: 'SE' }
        )
      ),
      format: 'JSONEachRow',
    })
  );
}, 30_000);

afterAll(async () => {
  const fixtures = await import('../../../../../test/fixtures');
  await deleteEvents();
  await fixtures.teardownPostgresFixtures(PROJECT_ID, ORG_ID);
});

const ARRAY_AGGREGATES: [IChartEventSegment, number][] = [
  ['property_sum', 200],
  ['property_average', 40],
  ['property_min', 10],
  ['property_max', 100],
  ['property_p50', 30],
  ['property_p95', 88],
  ['property_p99', 97.6],
];

describe('aggregating an array property', () => {
  it.each(
    ARRAY_AGGREGATES
  )('%s covers every numeric element', async (segment, expected) => {
    const item = series({ segment, property: CORE_USAGE });
    const chart = await service.execute(report(item));
    const aggregate = await service.executeAggregate(report(item));

    expect(chart.series[0]?.metrics.max).toBeCloseTo(expected);
    expect(aggregate.series[0]?.metrics.sum).toBeCloseTo(expected);
  });

  it('counts each user once, however many elements their events carry', async () => {
    const chart = await service.execute(
      report(series({ segment: 'property_average', property: CORE_USAGE }))
    );

    expect(chart.series[0]?.metrics.count).toBe(3);
  });

  it('leaves scalar properties as they were', async () => {
    const chart = await service.execute(
      report(
        series({ segment: 'property_average', property: 'properties.cpu' })
      )
    );

    // 10, 20, 60 and 5; "idle" is no number but its user still counts.
    expect(chart.series[0]?.metrics.max).toBeCloseTo(23.75);
    expect(chart.series[0]?.metrics.count).toBe(4);
  });
});

describe('distribution over an array property', () => {
  const buckets = async (aggregation: IPerUserAggregation) => {
    const chart = await service.execute(
      report(
        series({ perUser: { aggregation, property: CORE_USAGE } }),
        'distribution'
      )
    );
    return (chart.series[0]?.data ?? [])
      .filter((point) => point.count > 0)
      .map((point) => [point.date, point.count]);
  };

  // User a holds 10, 20, 30 and user b 40, 100; c has no finite element.
  it.each<[IPerUserAggregation, string, string]>([
    ['sum', '60 - 68', '132 - 140'],
    ['avg', '20 - 25', '65 - 70'],
    ['min', '10 - 13', '37 - 40'],
    ['max', '30 - 37', '93 - 100'],
    ['median', '20 - 25', '65 - 70'],
  ])('%s aggregates each user over their elements', async (aggregation, lowest, highest) => {
    expect(await buckets(aggregation)).toEqual([
      [lowest, 1],
      [highest, 1],
    ]);
  });

  it('distinct_count counts the different elements per user', async () => {
    expect(await buckets('distinct_count')).toEqual([
      ['1', 1],
      ['3', 1],
      ['4-5', 1],
    ]);
  });
});

describe('pickers of a saved custom event', () => {
  const reference = () => ({
    projectId: PROJECT_ID,
    event: 'All snapshots',
    customEventId,
  });

  it('lists the properties of every event it is made of', async () => {
    const properties = await service.listChartProperties(reference());

    expect(properties).toContain('properties.cpu');
    expect(properties).toContain(CORE_USAGE);
    expect(properties).toContain('properties.disk_free');
    expect(properties).not.toContain('properties.unrelated');
    expect(properties).not.toContain('name');
  });

  it('lists custom properties before the built-in fields', async () => {
    const properties = await service.listChartProperties(reference());
    const isCustom = properties.map((property) =>
      property.startsWith('properties.')
    );

    expect(isCustom.lastIndexOf(true)).toBeLessThan(isCustom.indexOf(false));
    expect(properties.indexOf('properties.disk_free')).toBeLessThan(
      properties.indexOf('os')
    );
  });

  it('lists the values of a property and of a top-level column', async () => {
    const diskFree = await service.getChartPropertyValues({
      ...reference(),
      property: 'properties.disk_free',
    });
    const country = await service.getChartPropertyValues({
      ...reference(),
      property: 'country',
    });

    expect(diskFree.values).toEqual(['77']);
    expect(country.values).toEqual(['SE']);
  });

  it('lists the values under every index of an array property', async () => {
    const usage = await service.getChartPropertyValues({
      ...reference(),
      property: CORE_USAGE,
    });

    expect(usage.values.sort()).toEqual(
      ['10', '100', '20', '30', '40', 'inf', 'n/a', 'nan'].sort()
    );
  });

  it('does not resolve a custom event of another project', async () => {
    await expect(
      service.listChartProperties({
        ...reference(),
        projectId: OTHER_PROJECT_ID,
      })
    ).rejects.toThrow('no longer exists');
  });
});
