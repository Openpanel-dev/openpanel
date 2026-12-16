import { describe, expect, it } from 'vitest';
import {
  formatFilterValues,
  getNumericFilterField,
  NUMERIC_FILTER_OPERATORS,
  parseNumericFilterInput,
  toNumericFilterInput,
} from './numeric-filter';

const secondsUnit = getNumericFilterField({ name: 'session.duration' })?.unit;

describe('getNumericFilterField', () => {
  it.each([
    'session.duration',
    'session.revenue',
    'session.event_count',
    'session.screen_view_count',
    'duration',
    'revenue',
  ])('knows %s is numeric', (name) => {
    expect(getNumericFilterField({ name })).toBeDefined();
    expect(getNumericFilterField({ name, type: 'string' })).toBeDefined();
  });

  it('leaves text fields and filters saved with another type alone', () => {
    expect(getNumericFilterField({ name: 'session.is_bounce' })).toBe(
      undefined
    );
    expect(getNumericFilterField({ name: 'properties.duration' })).toBe(
      undefined
    );
    expect(
      getNumericFilterField({ name: 'session.duration', type: 'date' })
    ).toBe(undefined);
  });
});

it('offers only operators ClickHouse accepts on a numeric column', () => {
  expect(NUMERIC_FILTER_OPERATORS).toEqual([
    'is',
    'isNot',
    'gt',
    'gte',
    'lt',
    'lte',
  ]);
});

describe('duration input', () => {
  it.each([
    ['2', '2000'],
    ['1.5', '1500'],
    ['0', '0'],
    ['0.0004', '0'],
  ])('stores %s seconds as %s milliseconds', (input, stored) => {
    expect(parseNumericFilterInput(input, secondsUnit)).toBe(stored);
  });

  it.each([
    '',
    ' ',
    'abc',
    '1,5',
    'Infinity',
    '1e306',
  ])('rejects %j', (input) => {
    expect(parseNumericFilterInput(input, secondsUnit)).toBeNull();
  });

  it('shows stored milliseconds as seconds', () => {
    expect(toNumericFilterInput('2000', secondsUnit)).toBe('2');
    expect(toNumericFilterInput(1500, secondsUnit)).toBe('1.5');
    expect(toNumericFilterInput(undefined, secondsUnit)).toBe('');
    expect(toNumericFilterInput('abc', secondsUnit)).toBe('abc');
  });
});

describe('formatFilterValues', () => {
  it('shows a filter from an existing link in seconds', () => {
    expect(
      formatFilterValues({
        name: 'session.duration',
        operator: 'gt',
        value: ['2000'],
      })
    ).toBe('2s');
  });

  it('names the stored unit of revenue and leaves counts bare', () => {
    expect(
      formatFilterValues({
        name: 'session.revenue',
        operator: 'gte',
        value: ['500'],
      })
    ).toBe('500 cents');
    expect(
      formatFilterValues({
        name: 'session.event_count',
        operator: 'is',
        value: ['3', '4'],
      })
    ).toBe('3, 4');
  });

  it('leaves the value of a text operator as it was written', () => {
    expect(
      formatFilterValues({
        name: 'session.duration',
        operator: 'contains',
        value: ['20'],
      })
    ).toBe('20');
  });
});
