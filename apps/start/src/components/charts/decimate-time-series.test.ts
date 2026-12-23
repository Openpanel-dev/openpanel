import { describe, expect, test } from 'vitest';
import { decimateTimeSeries } from './decimate-time-series';

const MAX_POINTS = 450;

const series = (length: number, valueAt: (index: number) => number | null) =>
  Array.from({ length }, (_, index) => ({ index, value: valueAt(index) }));

describe('decimateTimeSeries', () => {
  test('keeps a short start when the rest of the range is empty', () => {
    const data = series(1001, (index) => (index < 2 ? 100 - index * 60 : null));
    const values = decimateTimeSeries(data, MAX_POINTS, ['value'])
      .filter((point) => point.value !== null)
      .map((point) => [point.index, point.value]);

    expect(values).toEqual([
      [0, 100],
      [1, 40],
    ]);
  });

  test('still thins a long start, up to its last value', () => {
    const data = series(1001, (index) => (index < 600 ? index % 7 : null));
    const sampled = decimateTimeSeries(data, MAX_POINTS, ['value']);

    expect(sampled).toHaveLength(MAX_POINTS);
    expect(sampled.at(-1)?.index).toBe(599);
  });

  test('keeps the last value of any series', () => {
    const data = Array.from({ length: 1001 }, (_, index) => ({
      index,
      short: index < 2 ? 1 : null,
      long: index < 1000 ? index % 5 : null,
    }));
    const sampled = decimateTimeSeries(data, MAX_POINTS, ['short', 'long']);

    expect(sampled.at(-1)?.index).toBe(999);
  });

  test('spans the whole range when every point has a value', () => {
    const data = series(1001, (index) => index % 7);
    const sampled = decimateTimeSeries(data, MAX_POINTS, ['value']);

    expect(sampled).toHaveLength(MAX_POINTS);
    expect(sampled[0]?.index).toBe(0);
    expect(sampled.at(-1)?.index).toBe(1000);
  });
});
