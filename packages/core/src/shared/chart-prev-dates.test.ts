// Tests @openpanel/shared's previous-period helper from here because the root
// `test` script does not run packages/shared. Every chart's "vs previous
// period" comparison queries the window it returns.
import { describe, expect, test } from 'bun:test';
import { getChartPrevStartEndDate } from '@openpanel/shared';

describe('getChartPrevStartEndDate', () => {
  test('a single whole day compares with the whole day before it', () => {
    expect(
      getChartPrevStartEndDate({
        startDate: '2026-03-10 00:00:00',
        endDate: '2026-03-10 23:59:59',
      })
    ).toEqual({
      startDate: '2026-03-09 00:00:00',
      endDate: '2026-03-09 23:59:59',
    });
  });

  test('whole days ending at 23:59:59 compare with the same number of days, without overlap', () => {
    expect(
      getChartPrevStartEndDate({
        startDate: '2026-01-08 00:00:00',
        endDate: '2026-01-14 23:59:59',
      })
    ).toEqual({
      startDate: '2026-01-01 00:00:00',
      endDate: '2026-01-07 23:59:59',
    });
  });

  test('a range ending at the next midnight shifts back by its exact length', () => {
    expect(
      getChartPrevStartEndDate({
        startDate: '2026-01-01 00:00:00',
        endDate: '2026-01-09 00:00:00',
      })
    ).toEqual({
      startDate: '2025-12-24 00:00:00',
      endDate: '2026-01-01 00:00:00',
    });
  });

  test('a calendar month compares with the same number of days before it, not the previous calendar month', () => {
    expect(
      getChartPrevStartEndDate({
        startDate: '2026-02-01 00:00:00',
        endDate: '2026-02-28 23:59:59',
      })
    ).toEqual({
      startDate: '2026-01-04 00:00:00',
      endDate: '2026-01-31 23:59:59',
    });
  });

  test('a sub-day range shifts back by its own length', () => {
    expect(
      getChartPrevStartEndDate({
        startDate: '2026-01-10 12:00:00',
        endDate: '2026-01-10 12:30:00',
      })
    ).toEqual({
      startDate: '2026-01-10 11:30:00',
      endDate: '2026-01-10 12:00:00',
    });
  });
});
