import { expect, test } from 'bun:test';
import { groupByLabels, MAX_SERIES_POINTS } from './group-by-labels';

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

test('rejects a breakdown with more series than it can chart', () => {
  const size = Math.ceil(Math.sqrt(MAX_SERIES_POINTS)) + 1;
  const rows = Array.from({ length: size }, (_, i) => ({
    label_0: `series ${i}`,
    count: 1,
    date: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  }));

  expect(() => groupByLabels(rows)).toThrow('too many to chart');
});

test('rejects a result cut short by the query limit', () => {
  const row = { label_0: 'a', label_1: 'b', count: 1, date: DATE };
  const rows = Array.from({ length: MAX_SERIES_POINTS + 1 }, () => row);

  expect(() => groupByLabels(rows)).toThrow('too many series to chart');
});
