import { expect, test } from 'bun:test';
import { findNonPlainInput } from './input-guard';

test('accepts plain objects, arrays and dates', () => {
  expect(findNonPlainInput(undefined)).toBeNull();
  expect(findNonPlainInput('text')).toBeNull();
  expect(
    findNonPlainInput({
      projectId: 'p1',
      range: { startDate: new Date(), endDate: null },
      series: [{ name: 'a', filters: [] }],
      dictionary: Object.create(null),
    })
  ).toBeNull();
});

test('accepts shared and circular references', () => {
  const shared = { name: 'a' };
  const circular: Record<string, unknown> = { shared, again: shared };
  circular.self = circular;

  expect(findNonPlainInput(circular)).toBeNull();
});

test.each([
  '__proto__',
  'constructor',
  'prototype',
])('rejects a "%s" key at any depth', (key) => {
  const nested = JSON.parse(`{"a":[{"b":{"${key}":{"projectId":"x"}}}]}`);

  expect(findNonPlainInput(nested)).toContain(key);
});

test('rejects non-plain input objects', () => {
  const inherited = Object.create({ projectId: 'other' });

  expect(findNonPlainInput({ input: inherited })).not.toBeNull();
  expect(findNonPlainInput(new Map())).not.toBeNull();
});
