// Tests @openpanel/shared's object helpers from here because the root `test` script
// does not run packages/shared.
import { describe, expect, it } from 'bun:test';
import {
  isReservedPropertyKey,
  MAX_PROPERTY_DEPTH,
  TO_DOTS_MAX_KEYS,
  TO_DOTS_MAX_KEYS_PER_OBJECT,
  toDots,
  toObject,
  withoutReservedPropertyKeys,
} from '@openpanel/shared';

describe('toDots', () => {
  it('should convert an object to a dot object', () => {
    const obj = {
      a: 1,
      b: 2,
      array: ['1', '2', '3'],
      arrayWithObjects: [{ a: 1 }, { b: 2 }, { c: 3 }],
      objectWithArrays: { a: [1, 2, 3] },
      null: null,
      undefined,
      empty: '',
      jsonString: '{"a": 1, "b": 2}',
    };
    expect(toDots(obj)).toEqual({
      a: '1',
      b: '2',
      'array.0': '1',
      'array.1': '2',
      'array.2': '3',
      'arrayWithObjects.0.a': '1',
      'arrayWithObjects.1.b': '2',
      'arrayWithObjects.2.c': '3',
      'objectWithArrays.a.0': '1',
      'objectWithArrays.a.1': '2',
      'objectWithArrays.a.2': '3',
      'jsonString.a': '1',
      'jsonString.b': '2',
    });
  });

  it('should handle malformed JSON strings gracefully', () => {
    const obj = {
      validJson: '{"key":"value"}',
      malformedJson: '{"key":"unterminated string',
      startsWithBrace: '{not json at all',
      startsWithBracket: '[also not json',
      regularString: 'normal string',
    };

    expect(toDots(obj)).toEqual({
      'validJson.key': 'value',
      regularString: 'normal string',
    });
  });

  it('decodes a JSON-serialised Node Buffer instead of flattening its bytes', () => {
    const body = JSON.stringify({ signedPayload: 'abc' });
    const data = Array.from(new TextEncoder().encode(body));
    expect(toDots({ requestBody: { type: 'Buffer', data } })).toEqual({
      'requestBody.signedPayload': 'abc',
    });
  });

  it('keeps every root property up to the total cap', () => {
    const wide: Record<string, number> = {};
    for (let i = 0; i < TO_DOTS_MAX_KEYS_PER_OBJECT * 2; i++) {
      wide[`k${i}`] = i;
    }
    expect(Object.keys(toDots(wide))).toHaveLength(
      TO_DOTS_MAX_KEYS_PER_OBJECT * 2
    );
  });

  it('caps a wide root object at the total cap', () => {
    const wide: Record<string, number> = {};
    for (let i = 0; i < TO_DOTS_MAX_KEYS * 2; i++) {
      wide[`k${i}`] = i;
    }
    const result = toDots(wide);
    expect(Object.keys(result)).toHaveLength(TO_DOTS_MAX_KEYS);
    expect(result.k0).toBe('0');
    expect(result[`k${TO_DOTS_MAX_KEYS}`]).toBeUndefined();
  });

  it('applies the per-object limit to nested objects and arrays', () => {
    const longArray = Array.from(
      { length: TO_DOTS_MAX_KEYS_PER_OBJECT + 10 },
      (_, i) => i
    );
    const child: Record<string, number> = {};
    for (let i = 0; i < TO_DOTS_MAX_KEYS_PER_OBJECT + 10; i++) {
      child[`c${i}`] = i;
    }
    const result = toDots({ longArray, child, short: [1, 2] });
    const keys = Object.keys(result);
    expect(keys.filter((k) => k.startsWith('longArray.'))).toHaveLength(
      TO_DOTS_MAX_KEYS_PER_OBJECT
    );
    expect(keys.filter((k) => k.startsWith('child.'))).toHaveLength(
      TO_DOTS_MAX_KEYS_PER_OBJECT
    );
    expect(result[`longArray.${TO_DOTS_MAX_KEYS_PER_OBJECT}`]).toBeUndefined();
    expect(result['short.1']).toBe('2');
  });

  it('caps the total number of keys for deeply nested input', () => {
    const level = (child: unknown) =>
      Object.fromEntries(
        Array.from({ length: TO_DOTS_MAX_KEYS_PER_OBJECT }, (_, i) => [
          `k${i}`,
          child,
        ])
      );
    expect(Object.keys(toDots(level(level(level(1)))))).toHaveLength(
      TO_DOTS_MAX_KEYS
    );
  });

  it('strips lone surrogates and keeps valid pairs', () => {
    expect(toDots({ s: 'a\uD800b👋' })).toEqual({ s: 'ab👋' });
  });
});

describe('toObject', () => {
  it('rebuilds nested objects from dotted keys', () => {
    expect(toObject({ a: '1', 'b.c': '2', 'b.d.e': '3' })).toEqual({
      a: '1',
      b: { c: '2', d: { e: '3' } },
    });
  });

  it('lets a later key replace a scalar on its path', () => {
    expect(toObject({ a: '1', 'a.b': '2' })).toEqual({ a: { b: '2' } });
  });

  it('drops a __proto__ segment and leaves the prototype alone', () => {
    const result = toObject({ '__proto__.marker': 'yes' });
    expect(result).toEqual({});
    expect(({} as Record<string, unknown>).marker).toBeUndefined();
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  });
});

// Built with JSON.parse, as a request body or a ClickHouse row is, so
// `__proto__` is an own key rather than the prototype.
const WITH_RESERVED_KEYS = JSON.parse(`{
  "kept": "x",
  "constructor": "x",
  "prototype": "x",
  "__proto__": { "x": "y" },
  "constructor.prototype.x": "y",
  "a.__proto__.x": "y",
  "nested": { "kept": "x", "constructor": { "prototype": "x" } },
  "list": [{ "kept": "x", "__proto__": "x" }, "plain"]
}`);

describe('reserved property keys', () => {
  it('matches a reserved key and any dotted path with a reserved segment', () => {
    expect(isReservedPropertyKey('constructor')).toBe(true);
    expect(isReservedPropertyKey('a.prototype.b')).toBe(true);
    expect(isReservedPropertyKey('__proto__')).toBe(true);
    expect(isReservedPropertyKey('constructorName')).toBe(false);
    expect(isReservedPropertyKey('a.b')).toBe(false);
  });

  it('withoutReservedPropertyKeys drops them at the top level, nested, dotted and inside arrays', () => {
    expect(withoutReservedPropertyKeys(WITH_RESERVED_KEYS)).toEqual({
      kept: 'x',
      nested: { kept: 'x' },
      list: [{ kept: 'x' }, 'plain'],
    });
  });

  it('withoutReservedPropertyKeys leaves values other than plain objects alone', () => {
    const date = new Date(0);
    expect(withoutReservedPropertyKeys(date)).toBe(date);
    expect(withoutReservedPropertyKeys('constructor')).toBe('constructor');
    expect(withoutReservedPropertyKeys(null)).toBe(null);
  });

  it('toDots never flattens them, including inside a JSON string value', () => {
    expect(
      toDots({
        ...WITH_RESERVED_KEYS,
        json: '{"kept":"x","constructor":{"prototype":"x"}}',
      })
    ).toEqual({
      kept: 'x',
      'nested.kept': 'x',
      'list.0.kept': 'x',
      'list.1': 'plain',
      'json.kept': 'x',
    });
  });

  it('toObject skips a stored key with a reserved segment', () => {
    expect(
      toObject({
        kept: 'x',
        constructor: '{"prototype":{"x":"y"}}',
        'a.__proto__.x': 'y',
        'nested.prototype': 'x',
        'nested.kept': 'x',
      })
    ).toEqual({ kept: 'x', nested: { kept: 'x' } });
  });
});

describe('withoutReservedPropertyKeys on clean input', () => {
  it('returns the same object, so the common case allocates nothing', () => {
    const clean = { a: 'x', nested: { b: ['y', { c: 'z' }] } };
    expect(withoutReservedPropertyKeys(clean)).toBe(clean);
  });

  it('copies only the branch that held a reserved key', () => {
    const untouched = { b: 'y' };
    const input = { untouched, dirty: { constructor: 'x', kept: 'x' } };
    const result = withoutReservedPropertyKeys(input);
    expect(result).not.toBe(input);
    expect(result.untouched).toBe(untouched);
    expect(input.dirty).toHaveProperty('constructor', 'x');
  });
});

describe('withoutReservedPropertyKeys depth', () => {
  const nest = (levels: number): unknown => {
    let value: unknown = 'leaf';
    for (let level = 0; level < levels; level++) {
      value = [value];
    }
    return value;
  };

  it('keeps a value nested up to the limit as is', () => {
    const value = nest(MAX_PROPERTY_DEPTH);
    expect(withoutReservedPropertyKeys(value)).toBe(value);
  });

  it('cuts a value nested past the limit instead of overflowing the stack', () => {
    const result = withoutReservedPropertyKeys({
      kept: 'x',
      deep: nest(100_000),
    });
    expect(result.kept).toBe('x');
    expect(JSON.stringify(result).length).toBeLessThan(1000);
  });

  it('keeps the index of the items after a cut one', () => {
    let value: unknown = ['first', ['too deep'], 'third'];
    for (let level = 1; level < MAX_PROPERTY_DEPTH; level++) {
      value = [value];
    }

    let innermost: unknown = withoutReservedPropertyKeys(value);
    for (let level = 1; level < MAX_PROPERTY_DEPTH; level++) {
      innermost = (innermost as unknown[])[0];
    }

    expect(innermost).toEqual(['first', undefined, 'third']);
  });
});
