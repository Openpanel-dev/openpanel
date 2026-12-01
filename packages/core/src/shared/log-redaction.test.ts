// Tests @openpanel/shared's log redaction from here because the root `test`
// script does not run packages/shared.
import { describe, expect, it } from 'bun:test';
import {
  REDACTED,
  redactSensitive,
  redactUrlCredentials,
} from '@openpanel/shared/server';

describe('redactUrlCredentials', () => {
  it('replaces a token value and keeps the path', () => {
    expect(redactUrlCredentials('/mcp?token=abc123')).toBe(
      `/mcp?token=${REDACTED}`
    );
  });

  it('keeps parameters that are not sensitive', () => {
    expect(redactUrlCredentials('/mcp?token=abc123&projectId=proj-1')).toBe(
      `/mcp?token=${REDACTED}&projectId=proj-1`
    );
  });

  it('matches parameter names case-insensitively', () => {
    expect(
      redactUrlCredentials('/mcp?TOKEN=abc&Token=def&accessToken=ghi')
    ).toBe(`/mcp?TOKEN=${REDACTED}&Token=${REDACTED}&accessToken=${REDACTED}`);
  });

  it('replaces every occurrence of a repeated parameter', () => {
    expect(redactUrlCredentials('/mcp?token=abc&token=def')).toBe(
      `/mcp?token=${REDACTED}&token=${REDACTED}`
    );
  });

  it('covers OAuth codes, session ids and fragment tokens', () => {
    expect(
      redactUrlCredentials(
        'https://shop.example/cb?code=SECRET&session_id=cs_1&utm_source=mail#access_token=SECRET'
      )
    ).toBe(
      `https://shop.example/cb?code=${REDACTED}&session_id=${REDACTED}&utm_source=mail#access_token=${REDACTED}`
    );
  });

  it('finds URLs inside a longer text', () => {
    expect(
      redactUrlCredentials(
        'GET https://a.example/x?apikey=k failed, retrying https://b.example/y?token=t now'
      )
    ).toBe(
      `GET https://a.example/x?apikey=${REDACTED} failed, retrying https://b.example/y?token=${REDACTED} now`
    );
  });

  it('matches a percent-encoded name', () => {
    expect(redactUrlCredentials('/x?access%5Ftoken=abc')).toBe(
      `/x?access%5Ftoken=${REDACTED}`
    );
  });

  it('leaves text without parameters untouched', () => {
    expect(redactUrlCredentials('/mcp')).toBe('/mcp');
    expect(redactUrlCredentials('/mcp?')).toBe('/mcp?');
    expect(redactUrlCredentials('a = b')).toBe('a = b');
  });

  it('does not throw on malformed percent-encoding', () => {
    expect(redactUrlCredentials('/x?%zz=1&token=abc')).toBe(
      `/x?%zz=1&token=${REDACTED}`
    );
  });

  it('keeps the encoding of values it does not touch', () => {
    expect(redactUrlCredentials('/x?path=%2Fhome%3Fa%3Db&token=abc')).toBe(
      `/x?path=%2Fhome%3Fa%3Db&token=${REDACTED}`
    );
  });
});

describe('redactSensitive', () => {
  it('redacts sensitive keys by name', () => {
    expect(redactSensitive({ authorization: 'Bearer abc', page: 2 })).toEqual({
      authorization: REDACTED,
      page: 2,
    });
    expect(
      redactSensitive({ serviceAccountKey: '{"private_key":"x"}' })
    ).toEqual({ serviceAccountKey: REDACTED });
  });

  it('redacts URL credentials in string values under any key', () => {
    expect(
      redactSensitive({
        url: '/x?token=abc&foo=1',
        nested: { href: '/y?code=c' },
      })
    ).toEqual({
      url: `/x?token=${REDACTED}&foo=1`,
      nested: { href: `/y?code=${REDACTED}` },
    });
  });

  it('keeps only the diagnostic fields of an error, at any depth', () => {
    const cause = Object.assign(new Error('inner'), { payload: 'dropped' });
    const error = Object.assign(new Error('outer', { cause }), {
      code: 'ECONNRESET',
      command: { name: 'set', args: ['key', 'dropped'] },
    });

    const redacted = redactSensitive({ err: error }) as {
      err: Record<string, unknown>;
    };

    expect(Object.keys(redacted.err).sort()).toEqual(
      ['cause', 'code', 'message', 'name', 'stack'].sort()
    );
    expect(JSON.stringify(redacted)).not.toContain('dropped');
    expect((redacted.err.cause as { message: string }).message).toBe('inner');
  });

  it('drops objects nested past the depth limit instead of passing them through', () => {
    const deep = { a: { b: { c: { d: { e: { secretish: 'x' } } } } } };
    expect(JSON.stringify(redactSensitive(deep))).not.toContain('secretish');
  });
});
