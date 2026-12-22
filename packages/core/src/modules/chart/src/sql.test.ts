/**
 * SQL-shape tests for the chart statements: render, then `EXPLAIN <sql>` with the
 * bound params against the isolated `openpanel_test` ClickHouse (pinned by
 * test/preload.ts). EXPLAIN resolves columns and builds the plan without
 * executing, so UNKNOWN_IDENTIFIER / AMBIGUOUS_IDENTIFIER / bad JOIN ON
 * expressions surface without seeded data. WITH FILL TO < FROM is a runtime
 * check, so it is covered by a plain string assertion instead.
 *
 * The statements' only Postgres read (the project's cohorts, for the
 * all-cohorts breakdown) is stubbed to "no cohorts", which is the precondition
 * the all-cohorts cases assert on, and keeps this file independent of
 * whichever partial `prisma-client` mock a module-root service test left behind.
 * The real Postgres cohort path runs in ../chart.service.test.ts.
 */

import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import { type SqlFragment, sql } from '@openpanel/db/src/clickhouse/sql';
import { MAX_SERIES, MAX_SERIES_POINTS } from '../../../shared/group-by-labels';
import type {
  IChartBreakdown,
  IChartEvent,
} from '../../report/report.constants';
import type { AggregateChartSqlInput, ChartSqlInput } from './statement';

const cohortFindMany = mock(async () => []);
// Plain-object snapshot, not the live binding: restoring from the namespace
// import in afterAll would just re-apply the mock.
const actualPrismaClient = await import('@openpanel/db/src/prisma-client');
const realPrismaClient = { ...actualPrismaClient };
mock.module('@openpanel/db/src/prisma-client', () => ({
  ...realPrismaClient,
  db: { cohort: { findMany: cohortFindMany } },
}));

afterAll(async () => {
  mock.module('@openpanel/db/src/prisma-client', () => realPrismaClient);
});

let ch: typeof import('@openpanel/db/src/clickhouse/client').ch;
let deps: import('../../../services').ServiceDeps;
let buildChartSql: typeof import('./statement').getChartSql;
let buildAggregateChartSql: typeof import('./statement').getAggregateChartSql;

// IGetChartDataInput has display-only fields (metric, chartType, previous,
// etc.) that the SQL builders ignore; loosen the input type here.
type LooseChartInput = Partial<ChartSqlInput> &
  Pick<ChartSqlInput, 'event' | 'projectId' | 'timezone'>;
type LooseAggregateInput = Partial<AggregateChartSqlInput> &
  Pick<AggregateChartSqlInput, 'event' | 'projectId' | 'timezone'>;

async function getChartSql(input: LooseChartInput) {
  return render(await buildChartSql(deps, input as ChartSqlInput));
}

async function getAggregateChartSql(input: LooseAggregateInput) {
  return render(
    await buildAggregateChartSql(deps, input as AggregateChartSqlInput)
  );
}

interface Rendered {
  sql: string;
  params: Record<string, unknown>;
  /**
   * `sql` with every `{pN:Type}` substituted back to the literal value. The
   * field resolver binds `properties[<key>]` keys too, so an assertion about
   * the SHAPE of a map access reads this; an assertion about what is bound
   * reads `sql`/`params`.
   */
  text: string;
}

const PLACEHOLDER = /\{(p\d+):[^}]+\}/g;

function literal(value: unknown): string {
  if (Array.isArray(value)) {
    return `(${value.map(literal).join(', ')})`;
  }
  if (typeof value === 'string') {
    return `'${value.replace(/'/g, "\\'")}'`;
  }
  return String(value);
}

function render(fragment: SqlFragment): Rendered {
  const { query, query_params } = fragment.toStatement();
  return {
    sql: query,
    params: query_params,
    text: query.replace(PLACEHOLDER, (_match, name: string) =>
      literal(query_params[name])
    ),
  };
}

async function explain({ sql, params }: Rendered): Promise<void> {
  await ch.command({ query: `EXPLAIN ${sql}`, query_params: params });
}

const PROJECT_ID = 'test-sql-validation';
const START = '2026-04-14 00:00:00';
const END = '2026-05-15 00:00:00';

const event = (overrides: Partial<IChartEvent> = {}): IChartEvent => ({
  id: 'A',
  name: 'screen_view',
  segment: 'event',
  filters: [],
  ...overrides,
});

const breakdown = (name: string): IChartBreakdown => ({ id: name, name });

const base = {
  interval: 'day' as const,
  startDate: START,
  endDate: END,
  projectId: PROJECT_ID,
  timezone: 'UTC',
};

beforeAll(async () => {
  ({ ch } = await import('@openpanel/db/src/clickhouse/client'));
  const { testServiceDeps } = await import('../../../../test/service-deps');
  deps = await testServiceDeps();
  ({
    getChartSql: buildChartSql,
    getAggregateChartSql: buildAggregateChartSql,
  } = await import('./statement'));
  // EXPLAIN needs the openpanel_test schema to resolve columns against.
  const { bootstrapTestDatabases } = await import(
    '../../../../../../test/bootstrap-databases'
  );
  await bootstrapTestDatabases();
}, 30_000);

describe('getChartSql', () => {
  it('qualifies properties[...] with `e.` when group join is present (fixes AMBIGUOUS_IDENTIFIER)', async () => {
    const rendered = await getChartSql({
      event: event({
        segment: 'session',
        filters: [
          { name: 'group.plan', operator: 'is', value: ['pro'] },
          {
            name: 'properties.__query.utm_source',
            operator: 'is',
            value: ['awn'],
          },
        ],
      }),
      breakdowns: [
        breakdown('country'),
        breakdown('properties.__query.utm_source'),
      ],
      ...base,
    });

    // Every map access on the events table must be aliased — the `_g` join
    // also exposes a `properties` column, so the bare form is ambiguous.
    expect(rendered.text).not.toMatch(/(?<![._\w])properties\[/);
    expect(rendered.text).toContain("e.properties['__query.utm_source']");

    await explain(rendered);
  });

  it('works without group join (qualified form is still valid when alone)', async () => {
    await explain(
      await getChartSql({
        event: event({
          filters: [
            {
              name: 'properties.__query.utm_source',
              operator: 'is',
              value: ['awn'],
            },
          ],
        }),
        breakdowns: [breakdown('properties.__query.utm_source')],
        ...base,
      })
    );
  });

  it('drops the all-cohorts breakdown when the project has 0 cohorts', async () => {
    cohortFindMany.mockClear();
    const rendered = await getChartSql({
      event: event({ segment: 'user' }),
      breakdowns: [breakdown('cohort')],
      ...base,
    });

    expect(cohortFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId: PROJECT_ID } })
    );
    // The all-cohorts JOIN expanded to `_uc._uc_label_X = 'Unknown'`, a
    // constant predicate with no join key — CH rejects it. The fix is to
    // remove the breakdown entirely when there are no cohorts.
    expect(rendered.sql).not.toMatch(/_uc_label_\d+\s*=\s*'Unknown'/);
    expect(rendered.sql).not.toContain('_all_cohorts');

    await explain(rendered);
  });

  it('skips WITH FILL when endDate < startDate', async () => {
    const rendered = await getChartSql({
      event: event(),
      breakdowns: [],
      ...base,
      startDate: END, // inverted
      endDate: START,
    });

    expect(rendered.sql).not.toContain('WITH FILL');
    await explain(rendered);
  });

  it('skips WITH FILL when endDate equals startDate inverted (week)', async () => {
    const rendered = await getChartSql({
      event: event(),
      breakdowns: [],
      ...base,
      interval: 'week',
      startDate: END,
      endDate: START,
    });
    expect(rendered.sql).not.toContain('WITH FILL');
  });

  it('emits WITH FILL when the range is valid', async () => {
    const rendered = await getChartSql({
      event: event(),
      breakdowns: [],
      ...base,
    });
    expect(rendered.sql).toContain('WITH FILL');
    await explain(rendered);
  });

  it('normalizes ISO bounds in WITH FILL the same way as the WHERE range', async () => {
    for (const interval of [
      'minute',
      'hour',
      'day',
      'week',
      'month',
    ] as const) {
      const rendered = await getChartSql({
        event: event(),
        breakdowns: [],
        ...base,
        interval,
        startDate: '2025-01-15T00:00:00.000Z',
        endDate: '2025-01-15T01:00:00.000Z',
      });
      const fill = rendered.text.slice(rendered.text.indexOf('WITH FILL'));

      expect(rendered.text).toContain(
        "created_at >= toDateTime('2025-01-15 00:00:00')"
      );
      expect(fill).toContain("toDateTime('2025-01-15 00:00:00')");
      expect(fill).toContain("toDateTime('2025-01-15 01:00:00')");
      expect(Object.values(rendered.params)).not.toContain(
        '2025-01-15T00:00:00.000Z'
      );
      await explain(rendered);
    }
  });

  it('converts offset ISO bounds in WITH FILL to UTC', async () => {
    const rendered = await getChartSql({
      event: event(),
      breakdowns: [],
      ...base,
      interval: 'hour',
      startDate: '2025-01-15T05:30:00+05:30',
      endDate: '2025-01-15T06:30:00+05:30',
    });
    const fill = rendered.text.slice(rendered.text.indexOf('WITH FILL'));

    expect(fill).toContain("toDateTime('2025-01-15 00:00:00')");
    expect(fill).toContain("toDateTime('2025-01-15 01:00:00')");
  });

  describe('row limit of an aggregate chart', () => {
    const limitOf = async (overrides: Partial<LooseAggregateInput>) => {
      const rendered = await getAggregateChartSql({
        event: event(),
        breakdowns: [breakdown('path')],
        ...base,
        ...overrides,
      });
      await explain(rendered);
      return Number(/LIMIT (\d+)$/.exec(rendered.text.trim())?.[1]);
    };

    it.each([
      'event',
      'one_event_per_user',
    ] as const)('is one row past the series cap (%s)', async (segment) => {
      expect(await limitOf({ event: event({ segment }) })).toBe(MAX_SERIES + 1);
    });

    it('keeps a smaller requested limit and caps a larger one', async () => {
      expect(await limitOf({ limit: 10 })).toBe(10);
      expect(await limitOf({ limit: MAX_SERIES * 2 })).toBe(MAX_SERIES + 1);
    });

    it('is absent without a breakdown', async () => {
      expect(await limitOf({ breakdowns: [] })).toBeNaN();
    });
  });

  describe('row limit of a breakdown series', () => {
    const limitOf = async (overrides: Partial<LooseChartInput>) => {
      const rendered = await getChartSql({
        event: event(),
        breakdowns: [breakdown('path')],
        ...base,
        ...overrides,
      });
      await explain(rendered);
      return Number(/LIMIT (\d+)$/.exec(rendered.text.trim())?.[1]);
    };

    it.each([
      'event',
      'one_event_per_user',
    ] as const)('leaves room for every series, a straddled bucket and the fill rows (%s)', async (segment) => {
      const limit = await limitOf({
        event: event({ segment }),
        interval: 'month',
        startDate: '2026-04-28 00:00:00',
        endDate: '2026-05-04 23:59:59',
      });
      const touchedMonths = 2;
      expect(limit).toBe((MAX_SERIES + 1) * touchedMonths + 1);
    });

    it('leaves room for the hour that repeats when clocks go back', async () => {
      const limit = await limitOf({
        interval: 'hour',
        timezone: 'America/New_York',
        startDate: '2026-11-01 00:59:00',
        endDate: '2026-11-01 02:58:59',
      });
      const touchedHours = 4; // 00, 01 EDT, 01 EST, 02
      expect(limit).toBeGreaterThan(MAX_SERIES * touchedHours);
    });

    it('never exceeds the point budget', async () => {
      expect(await limitOf({ interval: 'hour' })).toBe(MAX_SERIES_POINTS + 1);
    });

    it('falls back to the point budget without a full range', async () => {
      expect(await limitOf({ startDate: '' })).toBe(MAX_SERIES_POINTS + 1);
    });

    it('is absent without a breakdown', async () => {
      expect(await limitOf({ breakdowns: [] })).toBeNaN();
    });
  });

  it('property metric (property_sum) with group join is unambiguous', async () => {
    const rendered = await getChartSql({
      event: event({
        segment: 'property_sum',
        property: 'properties.revenue_amount',
        filters: [{ name: 'group.plan', operator: 'is', value: ['pro'] }],
      }),
      breakdowns: [],
      ...base,
    });
    expect(rendered.text).toContain("e.properties['revenue_amount']");
    await explain(rendered);
  });

  // Filter value type casting (filter.type). A date property compared with
  // `gte` used to crash with `toFloat64('2019-01-01')`; declaring the type
  // routes both column and value through the matching ClickHouse cast.
  it('date-typed gte filter casts via best-effort toDate, not toFloat64', async () => {
    const rendered = await getChartSql({
      event: event({
        filters: [
          {
            name: 'properties.cook',
            operator: 'gte',
            value: ['2019-01-01'],
            type: 'date',
          },
        ],
      }),
      breakdowns: [],
      ...base,
    });
    expect(rendered.sql).toContain('toDate(parseDateTimeBestEffortOrNull');
    expect(rendered.sql).not.toContain('toFloat64');
    await explain(rendered);
  });

  it('number-typed gte filter casts via toFloat64OrNull', async () => {
    const rendered = await getChartSql({
      event: event({
        filters: [
          {
            name: 'properties.age',
            operator: 'gte',
            value: ['5'],
            type: 'number',
          },
        ],
      }),
      breakdowns: [],
      ...base,
    });
    expect(rendered.sql).toContain('toFloat64OrNull');
    await explain(rendered);
  });

  it('untyped gte filter keeps legacy toFloat64 casting', async () => {
    const rendered = await getChartSql({
      event: event({
        filters: [{ name: 'properties.age', operator: 'gte', value: ['5'] }],
      }),
      breakdowns: [],
      ...base,
    });
    expect(rendered.sql).toContain('toFloat64OrZero');
    await explain(rendered);
  });

  it('one_event_per_user segment still parses', async () => {
    await explain(
      await getChartSql({
        event: event({ segment: 'one_event_per_user' }),
        breakdowns: [],
        ...base,
      })
    );
  });

  // The subquery must not be aliased `subQuery`: the `e` every breakdown SELECT
  // is built with would be out of scope (UNKNOWN_IDENTIFIER on `e.properties`).
  it('one_event_per_user + a property breakdown resolves the events alias', async () => {
    const rendered = await getChartSql({
      event: event({ segment: 'one_event_per_user' }),
      breakdowns: [breakdown('properties.__query.utm_source')],
      ...base,
    });
    expect(rendered.sql).toContain(') as e');
    expect(rendered.sql).not.toContain('subQuery');
    await explain(rendered);
  });

  // Saved reports / older clients can send field names that don't match the
  // events schema; they must not be inlined verbatim.
  it('normalizes camelCase filter alias (referrerName → referrer_name)', async () => {
    const rendered = await getChartSql({
      event: event({
        filters: [{ name: 'referrerName', operator: 'is', value: ['email'] }],
      }),
      breakdowns: [],
      ...base,
    });
    expect(rendered.sql).toContain('referrer_name');
    expect(rendered.sql).not.toMatch(/(?<![._\w])referrerName/);
    await explain(rendered);
  });

  it('routes bare utm_source filter through properties map', async () => {
    const rendered = await getChartSql({
      event: event({
        filters: [{ name: 'utm_source', operator: 'is', value: ['awn'] }],
      }),
      breakdowns: [],
      ...base,
    });
    expect(rendered.text).toContain("properties['__query.utm_source']");
    // The unqualified `utm_source = …` form would fail with UNKNOWN_IDENTIFIER.
    expect(rendered.text).not.toMatch(/(?<![._\w])utm_source\s*=/);
    await explain(rendered);
  });

  it('drops unknown breakdown rather than emitting invalid identifier', async () => {
    // `temple_name` is a custom property (lives in properties map) saved as a
    // top-level breakdown; it must not be emitted as
    // `SELECT temple_name as _uc_label_1 FROM events`.
    const rendered = await getChartSql({
      event: event(),
      breakdowns: [breakdown('temple_name')],
      ...base,
    });
    expect(rendered.sql).not.toMatch(/(?<![._\w])temple_name/);
    expect(rendered.sql).not.toContain('_uc_label_1');
    await explain(rendered);
  });

  it('drops unknown filter rather than emitting invalid identifier', async () => {
    const rendered = await getChartSql({
      event: event({
        filters: [
          { name: 'totally_made_up_column', operator: 'is', value: ['x'] },
        ],
      }),
      breakdowns: [],
      ...base,
    });
    expect(rendered.sql).not.toMatch(/totally_made_up_column/);
    await explain(rendered);
  });

  it('binds the chart-level values as parameters, never as literals', async () => {
    const rendered = await getChartSql({
      event: event({ name: "it's a 'quoted' name" }),
      breakdowns: [],
      ...base,
      projectId: "proj'ect",
    });
    expect(rendered.sql).not.toContain("proj'ect");
    expect(rendered.sql).not.toContain("'quoted'");
    expect(Object.values(rendered.params)).toContain("proj'ect");
    expect(Object.values(rendered.params)).toContain("it's a 'quoted' name");
    await explain(rendered);
  });
});

describe('getAggregateChartSql', () => {
  it('drops all-cohorts breakdown on empty cohort project', async () => {
    cohortFindMany.mockClear();
    const rendered = await getAggregateChartSql({
      event: event({ segment: 'user' }),
      breakdowns: [breakdown('cohort')],
      ...base,
    });
    expect(cohortFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId: PROJECT_ID } })
    );
    expect(rendered.sql).not.toMatch(/_uc_label_\d+\s*=\s*'Unknown'/);
    expect(rendered.sql).not.toContain('_all_cohorts');
    await explain(rendered);
  });

  it('one_event_per_user + a group filter drops the outer WHERE', async () => {
    const rendered = await getAggregateChartSql({
      event: event({
        segment: 'one_event_per_user',
        filters: [{ name: 'group.plan', operator: 'is', value: ['pro'] }],
      }),
      breakdowns: [breakdown('properties.__query.utm_source')],
      ...base,
    });
    expect(rendered.sql).toContain(') as e');
    await explain(rendered);
  });

  it('properties + group breakdown is unambiguous', async () => {
    const rendered = await getAggregateChartSql({
      event: event({
        filters: [{ name: 'group.plan', operator: 'is', value: ['pro'] }],
      }),
      breakdowns: [breakdown('properties.__query.utm_source')],
      ...base,
    });
    expect(rendered.text).toContain("e.properties['__query.utm_source']");
    await explain(rendered);
  });
});

describe('profile-property narrowing', () => {
  const profileFilter = {
    id: 'f1',
    name: 'profile.properties.plan',
    operator: 'is' as const,
    value: ['pro'],
  };

  it('projects only the referenced keys as scalar columns in the profile CTE', async () => {
    const { text } = await getChartSql({
      event: event({ filters: [profileFilter] }),
      breakdowns: [breakdown('profile.properties.experiment')],
      ...base,
    });

    // The CTE selects one scalar column per key the join is read for...
    expect(text).toContain(
      "argMax(properties['experiment'], last_seen_at) as `profile.properties.experiment`"
    );
    // ...not for the filter, which compiles to its own id subquery.
    expect(text).not.toContain('as `profile.properties.plan`');
    expect(text).toContain(
      "HAVING argMax(properties['plan'], last_seen_at) = 'pro'"
    );
    // ...instead of every profile's whole Map...
    expect(text).not.toContain('as "profile.properties"');
    // ...and every ref in the query is rewritten to the scalar alias.
    expect(text).not.toContain("profile.properties['plan']");
    expect(text).not.toContain("profile.properties['experiment']");
  });

  it('does not join profiles for a profile filter alone', async () => {
    const { text } = await getChartSql({
      event: event({ filters: [profileFilter] }),
      breakdowns: [],
      ...base,
    });

    expect(text).not.toContain('LEFT ANY JOIN profile');
    expect(text).not.toContain('WITH profile AS');
    expect(text).toContain(
      "HAVING argMax(properties['plan'], last_seen_at) = 'pro'"
    );
  });

  it('falls back to the full Map for wildcard refs', async () => {
    const { text } = await getChartSql({
      event: event({
        filters: [
          {
            id: 'f1',
            name: 'profile.properties.experiments.*.name',
            operator: 'is' as const,
            value: ['a'],
          },
        ],
      }),
      breakdowns: [],
      ...base,
    });

    // mapExtractKeyLike needs the whole Map, so it must stay selected.
    expect(text).toContain(
      'argMax(properties, last_seen_at) as "profile.properties"'
    );
    // The pattern is a key inside the map, so the map prefix must be gone.
    expect(text).toContain("'experiments.%.name'");
    expect(text).not.toContain('profile.properties.experiments');
  });

  it('never narrows identifier-unsafe keys (backtick falls back to the Map)', async () => {
    const { text } = await getChartSql({
      event: event(),
      breakdowns: [breakdown('profile.properties.plan`tier')],
      ...base,
    });

    // The unsafe key keeps its original Map access against the full Map —
    // it must never be embedded in a backtick-quoted alias.
    expect(text).toContain(
      'argMax(properties, last_seen_at) as "profile.properties"'
    );
    expect(text).not.toContain('as `profile.properties.plan`tier`');
  });

  it('collects the math-metric property too', async () => {
    const { text } = await getChartSql({
      event: event({
        segment: 'property_average',
        property: 'profile.properties.age',
        filters: [profileFilter],
      }),
      breakdowns: [],
      ...base,
    });

    // The metric's key must be narrowed alongside the filter's — otherwise
    // the metric keeps reading the Map that narrowing just removed.
    expect(text).toContain(
      "argMax(properties['age'], last_seen_at) as `profile.properties.age`"
    );
    expect(text).not.toContain("profile.properties['age']");
  });

  it('creates the profile join for a metric-only profile property', async () => {
    // No profile filter or breakdown — the metric alone must still create
    // the CTE and join, or its scalar alias resolves against nothing.
    const { text } = await getChartSql({
      event: event({
        segment: 'property_average',
        property: 'profile.properties.age',
        filters: [],
      }),
      breakdowns: [],
      ...base,
    });

    expect(text).toContain('LEFT ANY JOIN profile ON profile.id = profile_id');
    expect(text).toContain(
      "argMax(properties['age'], last_seen_at) as `profile.properties.age`"
    );
  });

  it('metric-only profile property parses and resolves', async () => {
    await explain(
      await getChartSql({
        event: event({
          segment: 'property_average',
          property: 'profile.properties.age',
          filters: [],
        }),
        breakdowns: [],
        ...base,
      })
    );
  });

  it('math metric on a narrowed profile property parses and resolves', async () => {
    await explain(
      await getChartSql({
        event: event({
          segment: 'property_average',
          property: 'profile.properties.age',
          filters: [profileFilter],
        }),
        breakdowns: [],
        ...base,
      })
    );
  });

  it('narrowed chart SQL parses and resolves', async () => {
    await explain(
      await getChartSql({
        event: event({ filters: [profileFilter] }),
        breakdowns: [breakdown('profile.properties.experiment')],
        ...base,
      })
    );
  });

  it('narrowed aggregate chart SQL parses and resolves', async () => {
    const rendered = await getAggregateChartSql({
      event: event({ filters: [profileFilter] }),
      breakdowns: [breakdown('profile.properties.experiment')],
      ...base,
    });
    expect(rendered.sql).not.toContain("profile.properties['plan']");
    await explain(rendered);
  });
});

describe('profile join window', () => {
  const window =
    "created_at >= toDateTime('2026-04-14 00:00:00') AND created_at <= toDateTime('2026-05-15 00:00:00')";
  const profileBreakdown = [breakdown('profile.properties.plan')];

  it('loads only profiles with events of the series in the chart window', async () => {
    const rendered = await getChartSql({
      event: event(),
      breakdowns: profileBreakdown,
      ...base,
    });
    expect(rendered.text).toContain(
      `cityHash64(id) GLOBAL IN (SELECT cityHash64(profile_id) FROM events WHERE project_id = '${PROJECT_ID}' AND ${window} AND name IN ('screen_view'))`
    );
    await explain(rendered);
  });

  it('bounds a `*` series by the window alone', async () => {
    const rendered = await getAggregateChartSql({
      event: event({ name: '*' }),
      breakdowns: profileBreakdown,
      ...base,
    });
    expect(rendered.text).toContain(
      `cityHash64(id) GLOBAL IN (SELECT cityHash64(profile_id) FROM events WHERE project_id = '${PROJECT_ID}' AND ${window})`
    );
    await explain(rendered);
  });

  it('bounds the drill-down by its bucket', async () => {
    const { chartBucketProfilesQuery } = await import('./sql');
    const rendered = render(
      chartBucketProfilesQuery({
        projectId: PROJECT_ID,
        bucketDate: START,
        interval: 'day',
        event: { name: 'screen_view', filters: [] },
        breakdowns: { 'profile.properties.plan': 'pro' },
        limit: 10,
      })
    );
    expect(rendered.text).toContain(
      `cityHash64(id) GLOBAL IN (SELECT cityHash64(profile_id) FROM events WHERE project_id = '${PROJECT_ID}' AND toStartOfDay(created_at) = toDate('${START}') AND name IN ('screen_view'))`
    );
    await explain(rendered);
  });

  it('bounds the conversion join by both steps and the range', async () => {
    const { conversionQuery } = await import('./conversion.sql');
    const { getSelectPropertyKey } = await import('./field-resolution');
    const expression = getSelectPropertyKey(
      'profile.properties.plan',
      PROJECT_ID
    );
    const rendered = render(
      conversionQuery({
        projectId: PROJECT_ID,
        startDate: START,
        endDate: END,
        interval: 'day',
        group: 'profile_id',
        funnelWindowSeconds: 3600,
        firstEventMatch: sql`events.name = ${sql.string('screen_view')}`,
        secondEventMatch: sql`events.name = ${sql.string('sign_up')}`,
        eventNames: ['screen_view', 'sign_up'],
        firstEventWhere: null,
        secondEventWhere: null,
        breakdownSelects: [sql`${expression} as b_0`],
        breakdownExpressions: [expression],
        profileJoinFields: ['id', 'properties'],
        needsGroupArrayJoin: false,
        cohortJoins: [],
      })
    );
    expect(rendered.text).toContain(
      `cityHash64(id) GLOBAL IN (SELECT cityHash64(profile_id) FROM events WHERE project_id = '${PROJECT_ID}' AND created_at BETWEEN toDateTime('${START}') AND toDateTime('${END}') AND name IN ('screen_view', 'sign_up'))`
    );
    await explain(rendered);
  });
});

describe('single-pass total_count', () => {
  it('scans events exactly once and merges uniq states globally (no breakdown)', async () => {
    const { sql } = await getChartSql({
      event: event(),
      breakdowns: [],
      ...base,
    });
    expect(sql).not.toContain('_uc AS (');
    expect(sql).toContain('uniqState(profile_id) as _uc_state');
    expect(sql).toContain('uniqMerge(_uc_state) OVER () as total_count');
    expect(sql).toContain('* EXCEPT (_uc_state)');
    // exactly one scan of the events table
    expect(sql.match(/FROM events e/g)).toHaveLength(1);
  });

  it('partitions the merged uniq states by breakdown labels', async () => {
    const { sql } = await getChartSql({
      event: event(),
      breakdowns: [breakdown('properties.experiment')],
      ...base,
    });
    expect(sql).not.toContain('_uc AS (');
    expect(sql).not.toContain('LEFT ANY JOIN _uc');
    expect(sql).toContain(
      'uniqMerge(_uc_state) OVER (PARTITION BY label_1) as total_count'
    );
    expect(sql.match(/FROM events e/g)).toHaveLength(1);
  });

  it('keeps ORDER BY and WITH FILL outside the aggregation subquery', async () => {
    const { sql } = await getChartSql({
      event: event(),
      breakdowns: [],
      ...base,
    });
    // GROUP BY belongs to the inner scan; ORDER BY/FILL follow its closing paren
    expect(sql).toMatch(/GROUP BY[^)]*\)\s*ORDER BY date ASC/);
    expect(sql).toContain('WITH FILL');
  });

  it('single-pass chart SQL parses and resolves (no breakdown)', async () => {
    await explain(
      await getChartSql({ event: event(), breakdowns: [], ...base })
    );
  });

  it('single-pass chart SQL parses and resolves (breakdown + cohort + profile)', async () => {
    await explain(
      await getChartSql({
        event: event({
          filters: [
            {
              id: 'f1',
              name: 'profile.properties.plan',
              operator: 'is' as const,
              value: ['pro'],
            },
          ],
        }),
        breakdowns: [breakdown('properties.experiment')],
        ...base,
      })
    );
  });
});

describe('chartBucketProfilesQuery', () => {
  const bucket = {
    projectId: PROJECT_ID,
    bucketDate: START,
    interval: 'day' as const,
    event: { name: 'screen_view', filters: [] },
    breakdowns: {},
  };

  it('binds the caller-supplied LIMIT so the drill-down never gets the whole tail', async () => {
    const { chartBucketProfilesQuery } = await import('./sql');
    const rendered = render(chartBucketProfilesQuery({ ...bucket, limit: 7 }));

    expect(rendered.sql).toMatch(/LIMIT \{p\d+:UInt64\}$/);
    expect(rendered.text).toEndWith('LIMIT 7');
  });

  it('bounds the bucket and its profile join by the period of the chart', async () => {
    const { chartBucketProfilesQuery } = await import('./sql');
    const rendered = render(
      chartBucketProfilesQuery({
        ...bucket,
        startDate: START,
        endDate: END,
        breakdowns: { 'profile.properties.plan': 'pro' },
        limit: 7,
      })
    );
    const period = `created_at >= toDateTime('${START}') AND created_at <= toDateTime('${END}')`;

    expect(rendered.text.split(period)).toHaveLength(3);
    await explain(rendered);
  });

  it('keeps the LIMIT last when joins and breakdowns are present', async () => {
    const { chartBucketProfilesQuery } = await import('./sql');
    const rendered = render(
      chartBucketProfilesQuery({
        ...bucket,
        event: {
          name: 'screen_view',
          filters: [
            {
              id: 'f1',
              name: 'profile.email',
              operator: 'is' as const,
              value: ['a@example.com'],
            },
          ],
        },
        breakdowns: { country: 'US' },
        limit: 1000,
      })
    );

    expect(rendered.text).toEndWith('LIMIT 1000');
    await explain(rendered);
  });
});

describe('custom event series', () => {
  const customEvent = event({
    name: 'Used navigation',
    anyOf: [
      { name: 'menu_open', filters: [] },
      {
        name: 'screen_view',
        filters: [{ name: 'path', operator: 'is', value: ['/nav'] }],
      },
    ],
  });

  it('matches any item, each with its own filters', async () => {
    const rendered = await getChartSql({
      event: customEvent,
      breakdowns: [breakdown('country')],
      ...base,
    });
    expect(rendered.text).toContain(
      "(e.name IN ('menu_open') OR (e.name = 'screen_view' AND path = '/nav'))"
    );
    expect(rendered.text).toContain("'Used navigation' as label_0");
    await explain(rendered);
  });

  it('aggregate chart parses and resolves', async () => {
    await explain(
      await getAggregateChartSql({
        event: customEvent,
        breakdowns: [],
        ...base,
      })
    );
  });
});

describe('distribution (per-user) chart', () => {
  const distribution = { ...base, chartType: 'distribution' as const };

  it('buckets users by their event count by default', async () => {
    const rendered = await getChartSql({
      event: event(),
      breakdowns: [],
      ...distribution,
    });
    expect(rendered.text).toContain('count(*) as user_value');
    expect(rendered.text).toContain('GROUP BY profile_id');
    expect(Object.values(rendered.params)).toContainEqual([
      '1',
      '2',
      '3',
      '4-5',
      '6-10',
      '11+',
    ]);
    expect(rendered.text).not.toContain('WITH FILL');
    await explain(rendered);
  });

  it('ignores the segment', async () => {
    const rendered = await getChartSql({
      event: event({ segment: 'group' }),
      breakdowns: [],
      ...distribution,
    });
    expect(rendered.text).not.toContain('ARRAY JOIN groups');
    await explain(rendered);
  });

  it('aggregates a numeric column per user into equal-width bins', async () => {
    const rendered = await getChartSql({
      event: event({
        name: 'session_end',
        perUser: { aggregation: 'median', property: 'duration' },
      }),
      breakdowns: [],
      ...distribution,
    });
    expect(rendered.text).toContain('quantile(0.5)(duration) as user_value');
    expect(rendered.text).toContain('min(user_value) OVER ()');
    await explain(rendered);
  });

  it('casts a properties-map value and keeps distinct counts discrete', async () => {
    const sum = await getChartSql({
      event: event({
        perUser: { aggregation: 'sum', property: 'properties.value' },
      }),
      breakdowns: [],
      ...distribution,
    });
    const distinct = await getChartSql({
      event: event({
        perUser: { aggregation: 'distinct_count', property: 'properties.sku' },
      }),
      breakdowns: [],
      ...distribution,
    });
    expect(sum.text).toContain(
      "sum(toFloat64OrNull(e.properties['value'])) as user_value"
    );
    expect(sum.text).toContain("notEmpty(e.properties['value'])");
    expect(distinct.text).toContain(
      "uniqExact(e.properties['sku']) as user_value"
    );
    expect(distinct.text).not.toContain('OVER ()');
    await Promise.all([explain(sum), explain(distinct)]);
  });

  it('takes shared bins instead of working out its own range', async () => {
    const rendered = await getChartSql({
      event: event({
        perUser: { aggregation: 'sum', property: 'properties.value' },
      }),
      breakdowns: [],
      ...distribution,
      binRange: { lo: 1, hi: 5 },
    });
    expect(rendered.text).not.toContain('OVER ()');
    await explain(rendered);
  });

  it('matches nothing while no property is picked', async () => {
    const rendered = await getChartSql({
      event: event({ perUser: { aggregation: 'p90' } }),
      breakdowns: [],
      ...distribution,
    });
    expect(rendered.text).toContain('0 = 1');
    await explain(rendered);
  });

  it('groups per user and breakdown with profile, group and cohort joins', async () => {
    cohortFindMany.mockClear();
    const rendered = await getChartSql({
      event: event({
        perUser: {
          aggregation: 'max',
          property: 'profile.properties.age',
        },
        filters: [
          {
            name: 'profile.properties.plan',
            operator: 'is',
            value: ['pro'],
          },
          { name: 'group.plan', operator: 'is', value: ['pro'] },
        ],
      }),
      breakdowns: [
        breakdown('country'),
        breakdown('properties.__query.utm_source'),
        breakdown('cohort'),
      ],
      ...distribution,
    });
    expect(rendered.text).toContain('GROUP BY label_1, label_2, profile_id');
    expect(rendered.text).toContain('LEFT ANY JOIN profile');
    expect(rendered.text).toContain('ARRAY JOIN groups');
    await explain(rendered);
  });
});

describe('first time for user', () => {
  const firstOccurrences = (alias: string) =>
    `(${alias}.profile_id, ${alias}.created_at) GLOBAL IN (SELECT profile_id, min(created_at) AS first_seen FROM events WHERE project_id = '${PROJECT_ID}' AND name = 'screen_view' AND created_at <= toDateTime('${END}') GROUP BY profile_id HAVING first_seen >= toDateTime('${START}'))`;

  it("keeps only each user's first occurrence, taken over all history", async () => {
    const rendered = await getChartSql({
      event: event({ segment: 'user', firstTime: true }),
      breakdowns: [],
      ...base,
    });
    // The history scan has no lower bound: a user who did the event before
    // the range must not count again inside it.
    expect(rendered.text).toContain(firstOccurrences('e'));
    await explain(rendered);
  });

  it('leaves the series filters to the outer scan', async () => {
    const rendered = await getChartSql({
      event: event({
        firstTime: true,
        filters: [{ name: 'path', operator: 'is', value: ['/pricing'] }],
      }),
      breakdowns: [breakdown('country')],
      ...base,
    });
    expect(rendered.text).toContain(firstOccurrences('e'));
    expect(rendered.text).toContain("path = '/pricing'");
    await explain(rendered);
  });

  it('composes with a profile filter and a profile breakdown', async () => {
    await explain(
      await getChartSql({
        event: event({
          firstTime: true,
          filters: [
            {
              id: 'f1',
              name: 'profile.properties.plan',
              operator: 'is' as const,
              value: ['pro'],
            },
          ],
        }),
        breakdowns: [breakdown('profile.properties.plan')],
        ...base,
      })
    );
  });

  it('composes with one_event_per_user', async () => {
    const rendered = await getChartSql({
      event: event({ segment: 'one_event_per_user', firstTime: true }),
      breakdowns: [breakdown('properties.experiment')],
      ...base,
    });
    expect(rendered.text).toContain(firstOccurrences('e'));
    await explain(rendered);
  });

  it('applies to the aggregate chart', async () => {
    const rendered = await getAggregateChartSql({
      event: event({ firstTime: true }),
      breakdowns: [breakdown('country')],
      ...base,
    });
    expect(rendered.text).toContain(firstOccurrences('e'));
    await explain(rendered);
  });

  it("takes a custom event's first occurrence across its items", async () => {
    const rendered = await getChartSql({
      event: event({
        name: 'Used navigation',
        firstTime: true,
        anyOf: [
          { name: 'menu_open', filters: [] },
          {
            name: 'screen_view',
            filters: [{ name: 'path', operator: 'is', value: ['/nav'] }],
          },
        ],
      }),
      breakdowns: [],
      ...base,
    });
    expect(rendered.text).toContain(
      `FROM events WHERE project_id = '${PROJECT_ID}' AND (name IN ('menu_open') OR (name = 'screen_view' AND path = '/nav')) AND created_at <= toDateTime('${END}') GROUP BY profile_id`
    );
    await explain(rendered);
  });

  it('is ignored without the qualifier and for the any-event series', async () => {
    const plain = await getChartSql({
      event: event(),
      breakdowns: [],
      ...base,
    });
    const anyEvent = await getChartSql({
      event: event({ name: '*', firstTime: true }),
      breakdowns: [],
      ...base,
    });
    expect(plain.sql).not.toContain('first_seen');
    expect(anyEvent.sql).not.toContain('first_seen');
  });

  it('lists the users whose first occurrence is in the drill-down bucket', async () => {
    const { chartBucketProfilesQuery } = await import('./sql');
    const rendered = render(
      chartBucketProfilesQuery({
        projectId: PROJECT_ID,
        bucketDate: START,
        interval: 'day',
        event: { name: 'screen_view', filters: [], firstTime: true },
        breakdowns: {},
        limit: 10,
      })
    );
    expect(rendered.text).toContain(
      `(e.profile_id, e.created_at) GLOBAL IN (SELECT profile_id, min(created_at) AS first_seen FROM events WHERE project_id = '${PROJECT_ID}' AND name = 'screen_view' GROUP BY profile_id HAVING toStartOfDay(first_seen) = toDate('${START}'))`
    );
    await explain(rendered);
  });

  it('gates a conversion step on the qualified events table', async () => {
    const { conversionQuery } = await import('./conversion.sql');
    const { firstTimeCondition, rangePeriod } = await import('./first-time');
    const firstStepWhere = firstTimeCondition({
      event: { name: 'screen_view', firstTime: true },
      projectId: PROJECT_ID,
      eventsAlias: 'events',
      period: rangePeriod(START, END),
    });
    const rendered = render(
      conversionQuery({
        projectId: PROJECT_ID,
        startDate: START,
        endDate: END,
        interval: 'day',
        group: 'session_id',
        funnelWindowSeconds: 3600,
        firstEventMatch: sql`events.name = ${sql.string('screen_view')}`,
        secondEventMatch: sql`events.name = ${sql.string('sign_up')}`,
        eventNames: ['screen_view', 'sign_up'],
        firstEventWhere: firstStepWhere,
        secondEventWhere: null,
        breakdownSelects: [],
        breakdownExpressions: [],
        profileJoinFields: [],
        needsGroupArrayJoin: false,
        cohortJoins: [],
      })
    );
    expect(rendered.text).toContain(firstOccurrences('events'));
    await explain(rendered);
  });
});
