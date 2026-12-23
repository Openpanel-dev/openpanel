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

  test('keeps the end of a series that is shorter than another one', () => {
    const data = Array.from({ length: 1001 }, (_, index) => ({
      index,
      short: index < 2 ? 100 - index * 60 : null,
      middle: index < 501 ? index % 3 : null,
      long: index % 5,
    }));
    const indexes = decimateTimeSeries(data, MAX_POINTS, [
      'short',
      'middle',
      'long',
    ]).map((point) => point.index);

    expect(indexes.slice(0, 3)).toEqual([0, 1, 2]);
    expect(indexes).toEqual(expect.arrayContaining([500, 501, 1000]));
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    expect(indexes.length).toBeLessThanOrEqual(MAX_POINTS + 4);
  });

  test('adds at most two points per series when many end early', () => {
    const keys = Array.from({ length: 50 }, (_, serie) => `serie${serie}`);
    const data = Array.from({ length: 5000 }, (_, index) => ({
      index,
      ...Object.fromEntries(
        keys.map((key, serie) => [key, index <= serie * 100 ? 1 : null])
      ),
    }));
    const sampled = decimateTimeSeries(data, MAX_POINTS, keys);
    const indexes = new Set(sampled.map((point) => point.index));

    expect(keys.every((_, serie) => indexes.has(serie * 100))).toBe(true);
    expect(sampled.length).toBeLessThanOrEqual(MAX_POINTS + 2 * keys.length);
  });

  test('adds nothing for a series without values', () => {
    const data = Array.from({ length: 1001 }, (_, index) => ({
      index,
      empty: null,
      long: index % 5,
    }));

    expect(decimateTimeSeries(data, MAX_POINTS, ['empty', 'long'])).toEqual(
      decimateTimeSeries(data, MAX_POINTS, ['long'])
    );
  });

  test('spans the whole range when every point has a value', () => {
    const data = series(1001, (index) => index % 7);
    const sampled = decimateTimeSeries(data, MAX_POINTS, ['value']);

    expect(sampled).toHaveLength(MAX_POINTS);
    expect(sampled[0]?.index).toBe(0);
    expect(sampled.at(-1)?.index).toBe(1000);
  });
});
