import { expect, test } from 'bun:test';
import { BadRequestError } from './errors';
import {
  assertCompleteSeriesRows,
  groupByLabels,
  MAX_SERIES,
  MAX_SERIES_POINTS,
} from './group-by-labels';

const DATE = '2026-09-01 00:00:00';

test('an empty breakdown value before a set one keeps its position', () => {
  const groups = groupByLabels([
    {
      label_0: 'screen_view',
      label_1: '',
      label_2: 'AU',
      count: 3,
      date: DATE,
    },
    {
      label_0: 'screen_view',
      label_1: 'AU',
      label_2: '',
      count: 5,
      date: DATE,
    },
  ]);

  expect(groups.map((group) => group.name)).toEqual([
    ['screen_view', '', 'AU'],
    ['screen_view', 'AU'],
  ]);
  expect(groups.map((group) => group.data[0]?.count)).toEqual([3, 5]);
});

test('unset trailing breakdown values are dropped from the name', () => {
  const groups = groupByLabels([
    {
      label_0: 'screen_view',
      label_1: null,
      label_2: '',
      count: 1,
      date: DATE,
    },
  ]);

  expect(groups.map((group) => group.name)).toEqual([['screen_view']]);
});

test('a fill row without an event label forms no group but pads the dates', () => {
  const groups = groupByLabels([
    { label_0: 'screen_view', label_1: 'SE', count: 2, date: DATE },
    { label_0: '', count: 0, date: '2026-09-02 00:00:00' },
  ]);

  expect(groups).toHaveLength(1);
  expect(groups[0]?.data.map((point) => point.date)).toEqual([
    DATE,
    '2026-09-02 00:00:00',
  ]);
});

function seriesRows(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    label_0: 'screen_view',
    label_1: `/page/${i}`,
    count: 1,
    date: DATE,
  }));
}

test('charts a breakdown at the series cap, the fill group not counted', () => {
  const fillRow = { label_0: '', count: 0, date: '2026-09-02 00:00:00' };

  expect(groupByLabels([fillRow, ...seriesRows(MAX_SERIES)])).toHaveLength(
    MAX_SERIES
  );
});

test('rejects a breakdown past the series cap', () => {
  expect(() => groupByLabels(seriesRows(MAX_SERIES + 1))).toThrow(
    `more than ${MAX_SERIES} series`
  );
});

test('rejects series that pad out past the point budget', () => {
  const size = Math.ceil(Math.sqrt(MAX_SERIES_POINTS)) + 1;
  const rows = seriesRows(size).map((row, i) => ({
    ...row,
    date: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  }));

  expect(() => groupByLabels(rows)).toThrow(
    `${size} series over ${size} intervals`
  );
});

test('rejects more rows than the point budget, however few the series', () => {
  const row = { label_0: 'a', label_1: 'b', count: 1, date: DATE };
  const rows = Array.from({ length: MAX_SERIES_POINTS + 1 }, () => row);

  expect(() => groupByLabels(rows)).toThrow('too many series to chart');
});

test('rejects a result that reached its query limit', () => {
  expect(() => assertCompleteSeriesRows(99, 100)).not.toThrow();
  expect(() => assertCompleteSeriesRows(100, 100)).toThrow(BadRequestError);
});
