// The API runs in UTC; a preset range is counted in the project's timezone.
process.env.TZ = 'UTC';

import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { getDatesFromRange } from './chart-dates';

afterEach(() => {
  setSystemTime();
});

describe('getDatesFromRange', () => {
  it('lastMonth is the month before the project-local month', () => {
    // 07:00 on 1 May in Tokyo, still 30 April in UTC.
    setSystemTime(new Date('2026-04-30T22:00:00.000Z'));
    expect(getDatesFromRange('lastMonth', 'Asia/Tokyo')).toEqual({
      startDate: '2026-04-01 00:00:00',
      endDate: '2026-05-01 00:00:00',
    });
  });

  it('lastMonth in UTC', () => {
    setSystemTime(new Date('2026-05-15T12:00:00.000Z'));
    expect(getDatesFromRange('lastMonth', 'UTC')).toEqual({
      startDate: '2026-04-01 00:00:00',
      endDate: '2026-05-01 00:00:00',
    });
  });

  it('3m starts three project-local months back', () => {
    setSystemTime(new Date('2026-04-30T22:00:00.000Z'));
    expect(getDatesFromRange('3m', 'Asia/Tokyo').startDate).toBe(
      '2026-02-01 00:00:00'
    );
  });

  it('yesterday is the project-local day before, across a DST change', () => {
    // 00:30 on 30 March in Berlin, the night after clocks went forward.
    setSystemTime(new Date('2026-03-29T22:30:00.000Z'));
    expect(getDatesFromRange('yesterday', 'Europe/Berlin')).toEqual({
      startDate: '2026-03-29 00:00:00',
      endDate: '2026-03-29 23:59:59',
    });
  });
});
