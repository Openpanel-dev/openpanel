import { expect, test } from 'bun:test';
import { format } from './format';
import type { ConcreteSeries } from './types';

const definition = {
  type: 'event' as const,
  id: 'A',
  name: 'screen_view',
  segment: 'event' as const,
  filters: [],
};

function serie(
  definitionIndex: number,
  name: string[],
  count: number
): ConcreteSeries {
  return {
    id: `${definitionIndex}-${name.join('-')}`,
    definitionId: 'A',
    definitionIndex,
    name,
    context: { event: name[0], filters: [] },
    data: [{ date: '2026-09-01 00:00:00', count, total_count: count }],
    definition,
  };
}

function previousSums(current: ConcreteSeries[], previous: ConcreteSeries[]) {
  const chart = format(current, [definition, definition], false, previous);
  return Object.fromEntries(
    chart.series.map(({ names, metrics }) => [
      names.join('/'),
      metrics.previous?.sum?.value,
    ])
  );
}

test('pairs a series with the previous one of its definition and breakdown', () => {
  const sums = previousSums(
    [
      serie(0, ['first', 'SE', 'web'], 10),
      serie(1, ['second', 'SE', 'web'], 20),
      serie(0, ['first', 'NO', 'web'], 30),
    ],
    [
      serie(1, ['second', 'SE', 'web'], 2),
      serie(0, ['renamed', 'SE', 'web'], 1),
      serie(0, ['first', 'DK', 'web'], 3),
    ]
  );

  expect(sums).toEqual({
    'first/SE/web': 1,
    'second/SE/web': 2,
    'first/NO/web': undefined,
  });
});

test('keeps the first of several previous series with the same breakdown', () => {
  const sums = previousSums(
    [serie(0, ['first', 'SE'], 10)],
    [serie(0, ['a', 'SE'], 4), serie(0, ['b', 'SE'], 5)]
  );

  expect(sums).toEqual({ 'first/SE': 4 });
});
