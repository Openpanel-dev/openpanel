import { describe, expect, it } from 'bun:test';
import type { IInterval } from '../../report/report.constants';
import { limitPrevious, previousRatesBySerie } from './conversion-previous';

const serie = (id: string, rates: Record<string, number>) => ({
  id,
  data: Object.entries(rates).map(([date, rate]) => ({ date, rate })),
});

function ratesOf(
  interval: IInterval,
  current: { start: string; dates: string[] },
  previous: { start: string; rates: Record<string, number> }
) {
  return previousRatesBySerie({
    current: [
      serie('a', Object.fromEntries(current.dates.map((date) => [date, 1]))),
    ],
    previous: [serie('a', previous.rates)],
    currentStart: current.start,
    previousStart: previous.start,
    interval,
  }).byId.get('a');
}

describe('previousRatesBySerie', () => {
  it('pairs weeks when the periods start on different weekdays', () => {
    // The current period starts on a Wednesday, the previous one on a Friday.
    expect(
      ratesOf(
        'week',
        {
          start: '2024-03-06 00:00:00',
          dates: ['2024-03-03', '2024-03-10', '2024-03-17'],
        },
        {
          start: '2024-02-23 00:00:00',
          rates: { '2024-02-18': 10, '2024-02-25': 20 },
        }
      )
    ).toEqual({ '2024-03-03': 10, '2024-03-10': 20 });
  });

  it('pairs months of different lengths across a year', () => {
    expect(
      ratesOf(
        'month',
        {
          start: '2024-01-15 00:00:00',
          dates: ['2024-01-01', '2024-02-01'],
        },
        {
          start: '2023-11-30 00:00:00',
          rates: { '2023-11-01': 10, '2023-12-01': 20 },
        }
      )
    ).toEqual({ '2024-01-01': 10, '2024-02-01': 20 });
  });

  it('pairs hours when the period starts within one', () => {
    expect(
      ratesOf(
        'hour',
        {
          start: '2024-03-05 09:37:00',
          dates: ['2024-03-05 09:00:00', '2024-03-06 09:00:00'],
        },
        {
          start: '2024-03-04 09:36:00',
          rates: { '2024-03-04 09:00:00': 10, '2024-03-05 09:00:00': 20 },
        }
      )
    ).toEqual({ '2024-03-05 09:00:00': 10, '2024-03-06 09:00:00': 20 });
  });

  it('covers the days only another series has data on', () => {
    const rates = previousRatesBySerie({
      current: [
        serie('a', { '2024-03-04 00:00:00': 1 }),
        serie('b', { '2024-03-05 00:00:00': 1 }),
      ],
      previous: [serie('a', { '2024-03-03 00:00:00': 30 })],
      currentStart: '2024-03-04 00:00:00',
      previousStart: '2024-03-02 00:00:00',
      interval: 'day',
    });

    expect(rates.byId.get('a')).toEqual({ '2024-03-05 00:00:00': 30 });
    expect(rates.byId.has('b')).toBe(false);
  });

  it('lists no zeros and stops at the last date the previous period reached', () => {
    const rates = previousRatesBySerie({
      current: [
        serie('a', {
          '2024-03-04 00:00:00': 1,
          '2024-03-05 00:00:00': 1,
          '2024-03-06 00:00:00': 1,
        }),
      ],
      previous: [
        serie('a', { '2024-03-01 00:00:00': 30, '2024-03-02 00:00:00': 0 }),
      ],
      currentStart: '2024-03-04 00:00:00',
      previousStart: '2024-03-01 00:00:00',
      interval: 'day',
    });

    expect(rates.byId.get('a')).toEqual({ '2024-03-04 00:00:00': 30 });
    expect(rates.until).toBe('2024-03-05 00:00:00');
  });

  it('has nothing for a series whose previous period is empty', () => {
    expect(
      ratesOf(
        'day',
        { start: '2024-03-04 00:00:00', dates: ['2024-03-04 00:00:00'] },
        { start: '2024-03-03 00:00:00', rates: {} }
      )
    ).toBeUndefined();
  });
});

describe('limitPrevious', () => {
  const previous = [serie('x', {}), serie('y', {}), serie('a', {})];

  it('keeps the series the current chart shows first', () => {
    const limited = limitPrevious(previous, [serie('a', {})], 2);
    expect(limited.map(({ id }) => id)).toEqual(['a', 'x']);
  });

  it('leaves the order alone below the limit', () => {
    expect(limitPrevious(previous, [serie('a', {})], 3)).toBe(previous);
  });
});
