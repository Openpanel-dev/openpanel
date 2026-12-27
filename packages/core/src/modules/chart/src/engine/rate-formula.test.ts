import { describe, expect, it } from 'bun:test';
import type { IChartEventSegment } from '../../../report/report.constants';
import { compute } from './compute';
import { format } from './format';
import type { ConcreteSeries } from './types';

const DATES = ['2026-09-07', '2026-09-08', '2026-09-13', '2026-09-14'];
const ALPHA_IDS = ['A', 'B', 'C', 'D'];

// Monday, Tuesday and Sunday: 55 signups from 2,010 visitors, 2.74%.
const SIGNUPS = [50, 0, 5];
const VISITORS = [1000, 1000, 10];

interface Input {
  counts: number[];
  segment?: IChartEventSegment;
  breakdown?: string;
  uniqueUsers?: number;
}

function eventSerie(definitionIndex: number, input: Input): ConcreteSeries {
  const { counts, segment = 'event', breakdown, uniqueUsers } = input;
  const id = ALPHA_IDS[definitionIndex]!;
  return {
    id: `${id}-${breakdown}`,
    definitionId: id,
    definitionIndex,
    name: breakdown ? [id, breakdown] : [id],
    context: { event: id, filters: [] },
    data: counts.map((count, index) => ({
      date: DATES[index]!,
      count,
      // As the query returns it: a filled day carries no unique users.
      total_count: count === 0 ? 0 : uniqueUsers,
    })),
    definition: { type: 'event', id, name: id, segment, filters: [] },
  };
}

/** Charts formulas over A and B; only the formulas are visible by default. */
function chart(
  formulas: string[],
  current: [Input[], Input[]],
  {
    previous,
    datesAreBuckets,
    hideSeries = ['A', 'B'],
  }: {
    previous?: [Input[], Input[]];
    datesAreBuckets?: boolean;
    hideSeries?: string[];
  } = {}
) {
  const definitions = [
    ...current.map(([input], index) => ({
      type: 'event' as const,
      id: ALPHA_IDS[index]!,
      name: ALPHA_IDS[index]!,
      segment: input?.segment ?? 'event',
    })),
    ...formulas.map((formula, index) => ({
      type: 'formula' as const,
      id: ALPHA_IDS[current.length + index]!,
      formula,
      hideSeries,
    })),
  ];
  const run = (period: [Input[], Input[]]) =>
    compute(
      period.flatMap((inputs, index) =>
        inputs.map((input) => eventSerie(index, input))
      ),
      definitions,
      { datesAreBuckets }
    );
  return format(
    run(current),
    definitions,
    false,
    previous ? run(previous) : null
  );
}

const week: [Input[], Input[]] = [
  [{ counts: SIGNUPS }],
  [{ counts: VISITORS }],
];

function summary(formula: string, input = week) {
  const { sum, average } = chart([formula], input).series[0]!.metrics;
  return { sum, average };
}

describe('sum and average of a rate formula', () => {
  it('are the rate of the whole period', () => {
    const result = chart(['A / B * 100'], week);

    expect(result.series[0]?.data.map((point) => point.count)).toEqual([
      5, 0, 50,
    ]);
    expect(result.series[0]?.metrics).toMatchObject({
      sum: 2.74,
      average: 2.74,
      min: 0,
      max: 50,
    });
    expect(result.metrics).toMatchObject({
      sum: 2.74,
      average: 2.74,
      min: 0,
      max: 50,
    });
  });

  it.each([
    ['100 * A / B', 2.74],
    ['A / (A + B) * 100', 2.66],
    ['(B - A) / B * 100', 97.26],
    ['100 - A / B * 100', 97.26],
    ['-(A / B) * 100', -2.74],
    ['B / A', 36.55],
  ])('%s', (formula, rate) => {
    expect(summary(formula)).toEqual({ sum: rate, average: rate });
  });

  it('compares with the rate of the previous period', () => {
    const { metrics } = chart(['A / B * 100'], week, {
      previous: [[{ counts: [10, 0, 10] }], [{ counts: [1000, 1000, 500] }]],
    }).series[0]!;

    expect(metrics.previous?.sum).toMatchObject({
      value: 0.8,
      state: 'positive',
    });
    expect(metrics.previous?.average?.value).toBe(0.8);
  });

  it('are worked out and ranked per breakdown', () => {
    const { series } = chart(
      ['A / B * 100'],
      [
        [
          { breakdown: 'SE', counts: [1, 0] },
          { breakdown: 'NO', counts: [100, 100] },
        ],
        [
          { breakdown: 'SE', counts: [1, 999] },
          { breakdown: 'NO', counts: [1000, 1000] },
        ],
      ]
    );

    expect(series.map(({ names, metrics }) => [names[1], metrics.sum])).toEqual(
      [
        ['NO', 10],
        ['SE', 0.1],
      ]
    );
  });

  it('are 0 when nothing happened in the period', () => {
    expect(
      summary('A / B * 100', [[{ counts: [0, 0, 0] }], [{ counts: [0, 0, 0] }]])
    ).toEqual({ sum: 0, average: 0 });
  });

  it('count a returning user once', () => {
    // $10 a day from the same ten users: $3 each over the period.
    expect(
      summary('A / B', [
        [{ counts: [0, 10, 10, 10], segment: 'property_sum' }],
        [{ counts: [0, 10, 10, 10], segment: 'user', uniqueUsers: 10 }],
      ])
    ).toEqual({ sum: 3, average: 3 });
  });

  it('follow a formula that uses another formula', () => {
    const sums = (formulas: string[]) =>
      Object.fromEntries(
        chart(formulas, week).series.map(({ event, metrics }) => [
          event.id,
          metrics.sum,
        ])
      );

    expect(sums(['A / B', 'C * 100'])).toEqual({ C: 0.03, D: 2.74 });
    expect(sums(['A + B', 'A / C * 100'])).toEqual({ C: 2065, D: 2.66 });
  });

  it('match the only point of a chart without a time axis', () => {
    expect(
      summary('A / B * 100', [[{ counts: [55] }], [{ counts: [2010] }]])
    ).toEqual({ sum: 2.74, average: 2.74 });
  });
});

describe('average of a chart that mixes a rate with another series', () => {
  it.each([
    ['weighs both by their points', [16, 16], 50],
    ['skips a rate of 0, like any 0', [0, 0], 20],
  ])('%s', (_, counts, average) => {
    const { metrics } = chart(
      ['A / B * 100'],
      [[{ counts }], [{ counts: [20, 20] }]],
      { hideSeries: ['A'] }
    );

    expect(metrics.average).toBe(average);
  });
});

describe('sum and average of any other formula', () => {
  it.each([
    ['A + B', 2065, 688.33],
    ['B - A', 1955, 651.67],
    ['A * 2', 110, 55],
    ['A * B', 50_050, 25_025],
    ['7', 21, 7],
    ['A / (B + 1) * 1000', 504.5, 252.25],
    ['round(A / B * 100, 1)', 55, 27.5],
  ])('%s still runs over the points', (formula, sum, average) => {
    expect(summary(formula)).toEqual({ sum, average });
  });

  it.each([
    'property_average',
    'property_p95',
    'user_average',
    'group',
  ] as const)('a ratio over %s still runs over the points', (segment) => {
    expect(
      summary('A / B * 100', [
        [{ counts: SIGNUPS }],
        [{ counts: VISITORS, segment }],
      ])
    ).toEqual({ sum: 55, average: 27.5 });
  });

  it('leaves distribution buckets alone', () => {
    const { metrics } = chart(['A / B * 100'], week, { datesAreBuckets: true })
      .series[0]!;

    expect(metrics).toMatchObject({ sum: 55, average: 27.5 });
  });
});
