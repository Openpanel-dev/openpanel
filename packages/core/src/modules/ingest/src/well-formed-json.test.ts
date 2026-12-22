import { describe, expect, it } from 'bun:test';
import { stringifyWellFormed } from './well-formed-json';

const SLICED_EMOJI = 'Signed up 🎉'.slice(0, 11);

describe('stringifyWellFormed', () => {
  it('replaces a lone surrogate in a value with U+FFFD', () => {
    const output = stringifyWellFormed({ name: SLICED_EMOJI });
    expect(output).toBe('{"name":"Signed up \uFFFD"}');
  });

  it('cleans nested values, array items and keys', () => {
    const output = stringifyWellFormed({
      properties: { [`a${SLICED_EMOJI}`]: [SLICED_EMOJI, 1, null] },
    });
    expect(output).not.toContain('\\ud');
    expect(JSON.parse(output)).toEqual({
      properties: {
        'aSigned up \uFFFD': ['Signed up \uFFFD', 1, null],
      },
    });
  });

  it('keeps a real key over a malformed key cleaned into the same text', () => {
    const payload = JSON.parse('{"\\ud800":"bad","\uFFFD":"keep"}');
    expect(JSON.parse(stringifyWellFormed(payload))).toEqual({
      '\uFFFD': 'keep',
    });
    const reversed = JSON.parse('{"\uFFFD":"keep","\\ud800":"bad"}');
    expect(JSON.parse(stringifyWellFormed(reversed))).toEqual({
      '\uFFFD': 'keep',
    });
  });

  it('keeps the first of two malformed keys cleaned into the same text', () => {
    const payload = JSON.parse('{"\\ud800":"first","\\udc00":"second"}');
    expect(JSON.parse(stringifyWellFormed(payload))).toEqual({
      '\uFFFD': 'first',
    });
  });

  it('keeps an own __proto__ property when it cleans the object', () => {
    const payload = JSON.parse('{"__proto__":{"a":1},"name":"\\ud800"}');
    expect(JSON.parse(stringifyWellFormed(payload))).toEqual(
      JSON.parse('{"__proto__":{"a":1},"name":"\uFFFD"}')
    );
  });

  it('keeps complete emoji and ordinary payloads byte for byte', () => {
    const payload = { name: 'Signed up 🎉', properties: { count: 2 } };
    expect(stringifyWellFormed(payload)).toBe(JSON.stringify(payload));
  });

  it('keeps a literal backslash-u text unchanged', () => {
    const payload = { name: 'path\\ud83d' };
    expect(stringifyWellFormed(payload)).toBe(JSON.stringify(payload));
  });
});
