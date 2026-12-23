import { describe, expect, test } from 'vitest';
import { buildRetentionPoints, retentionAverageRate } from './retention-points';

// Day 2 is a genuine zero; no cohort has reached days 4 to 6 yet.
const AVERAGE_ROW = {
  cohort_interval: 'Weighted Average',
  sum: 70,
  values: [70, 28, 0, 14, null, null, null],
  percentages: [1, 0.4, 0, 0.2, null, null, null],
};

describe('retentionAverageRate', () => {
  test('averages the reached periods, zeros included', () => {
    // (100 + 40 + 0 + 20) / 4. Over all seven periods it would be 22.86, and
    // without the genuine zero 53.33.
    expect(retentionAverageRate(AVERAGE_ROW)).toBeCloseTo(40);
  });

  test('is null, not 0, when no period is reached', () => {
    const row = { ...AVERAGE_ROW, percentages: [null, null] };
    expect(retentionAverageRate(row)).toBeNull();
    expect(retentionAverageRate({ ...row, percentages: [0, null] })).toBe(0);
  });
});

describe('buildRetentionPoints', () => {
  const points = buildRetentionPoints(AVERAGE_ROW);

  test('stops the curve and its average line at the last reached period', () => {
    expect(points.map((point) => point.percentage)).toEqual([
      100,
      40,
      0,
      20,
      null,
      null,
      null,
    ]);
    expect(points.map((point) => point.average)).toEqual([
      40,
      40,
      40,
      40,
      null,
      null,
      null,
    ]);
  });

  test('has no retained users to show for an unreached period', () => {
    expect(points[2]?.retained).toBe(0);
    expect(points[4]?.retained).toBeNull();
  });
});
