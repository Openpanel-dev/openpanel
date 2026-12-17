import { describe, expect, test } from 'vitest';
import {
  getConversionDates,
  toConversionRechartData,
} from './use-conversion-rechart-data-model';

type Series = Parameters<typeof toConversionRechartData>[0];
type Serie = Series[number];

const FIRST = '2024-03-04 00:00:00';
const SECOND = '2024-03-05 00:00:00';
const THIRD = '2024-03-06 00:00:00';

function serie(
  id: string,
  dates: string[],
  previousRateByDate?: Record<string, number>
): Serie {
  return {
    id,
    breakdowns: [id],
    previousRateByDate,
    data: dates.map((date, index) => ({
      date,
      total: 4,
      conversions: 2,
      rate: 50,
      previousRate: previousRateByDate?.[date],
      timestamp: new Date(date).getTime(),
      serieIndex: 0,
      index,
      serie: { id, breakdowns: [id] },
    })),
  };
}

describe('getConversionDates', () => {
  test('takes every date any series has, in order', () => {
    expect(
      getConversionDates([serie('a', [THIRD]), serie('b', [FIRST, SECOND])])
    ).toEqual([FIRST, SECOND, THIRD]);
  });

  test('is empty without data', () => {
    expect(getConversionDates([serie('a', [])])).toEqual([]);
  });
});

describe('toConversionRechartData', () => {
  const series = [
    serie('a', [SECOND], { [FIRST]: 25 }),
    serie('b', [FIRST, SECOND]),
  ];
  const [first, second, third] = toConversionRechartData(series, {
    dates: [FIRST, SECOND, THIRD],
    previousUntil: SECOND,
  });

  test('a series without data on a date reads zero there', () => {
    expect(first).toMatchObject({
      date: FIRST,
      'a:rate': 0,
      'a:total': 0,
      'a:conversions': 0,
      'b:rate': 50,
    });
    expect(second).toMatchObject({ 'a:rate': 50, 'a:total': 4 });
  });

  test('keeps the previous rate on a date the series has no current data', () => {
    expect(first?.['a:previousRate']).toBe(25);
    expect(second?.['a:previousRate']).toBe(0);
  });

  test('has no previous rate past the previous period', () => {
    expect(third?.['a:previousRate']).toBeUndefined();
  });

  test('a series without previous data has no previous rate', () => {
    expect(first?.['b:previousRate']).toBeUndefined();
  });
});
