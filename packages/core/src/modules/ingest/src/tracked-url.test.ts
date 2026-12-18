import { describe, expect, it } from 'bun:test';
import {
  isDroppedQueryParam,
  sanitizeQueryRecord,
  sanitizeReferrerName,
  sanitizeTrackedProperties,
  sanitizeTrackedUrl,
  toOriginAndPath,
} from './tracked-url';

describe('isDroppedQueryParam', () => {
  it.each([
    'token',
    'reset_token',
    'resetToken',
    'access_token',
    'id_token',
    'refresh_token',
    'ACCESS_TOKEN',
    'code',
    'session_id',
    'sessionId',
    'checkout_session',
    'password',
    'client_secret',
    'key',
    'api_key',
    'apiKey',
    'APIKey',
    'auth',
    'auth_code',
    'oauth_code',
    'sig',
    'signature',
    'X-Amz-Signature',
    'X-Amz-Credential',
    'otp',
    'magic-link-token',
    'magic',
    'state',
    'STATE',
    'pass',
    'pwd',
    'nonce',
    'jwt',
    'reset',
    'password_reset',
    'invite',
    'invite_code',
    'resettoken',
    'magiclink',
    'invitecode',
    'sid',
  ])('drops %s', (name) => {
    expect(isDroppedQueryParam(name)).toBe(true);
  });

  it.each([
    'utm_source',
    'utm_campaign',
    'ref',
    'gclid',
    'fbclid',
    'page',
    'q',
    'keyword',
    'promo_code',
    'zip_code',
    'country_code',
    'us_state',
    'boarding_pass',
    'preset',
    'tab',
    'id',
    'monkey',
  ])('keeps %s', (name) => {
    expect(isDroppedQueryParam(name)).toBe(false);
  });

  const JWT =
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';

  it.each([
    ['email', 'ada@example.com'],
    ['u', ' ada+news@mail.example.co.uk '],
    ['to', 'ada@example..com'],
    ['next', JWT],
  ])('drops %s when its value is %s', (name, value) => {
    expect(isDroppedQueryParam(name, value)).toBe(true);
  });

  it.each([
    ['q', 'shoes'],
    ['handle', '@ada'],
    ['v', '1.2.3'],
    ['color', 'red'],
    ['to', 'ada@example.'],
    ['to', 'ada@.com'],
    ['to', 'a@b@example.com'],
    ['to', 'ada @example.com'],
  ])('keeps %s=%s', (name, value) => {
    expect(isDroppedQueryParam(name, value)).toBe(false);
  });

  it.each([
    'utm_source',
    'utm_session_token',
    'UTM_Content',
    'ref',
    'gclid',
    'fbclid',
    'msclkid',
    'ttclid',
    'li_fat_id',
  ])('always keeps %s, whatever its value', (name) => {
    expect(isDroppedQueryParam(name, 'ada@example.com')).toBe(false);
  });
});

describe('sanitizeTrackedUrl', () => {
  it('drops secret parameters and keeps the rest with their encoding', () => {
    expect(
      sanitizeTrackedUrl(
        'https://shop.example/reset?token=abc&utm_source=mail&q=a%20b&code=xyz'
      )
    ).toBe('https://shop.example/reset?utm_source=mail&q=a%20b');
  });

  it('drops the query mark when nothing is left', () => {
    expect(sanitizeTrackedUrl('https://shop.example/cb?code=1&state=s')).toBe(
      'https://shop.example/cb'
    );
    expect(sanitizeTrackedUrl('https://shop.example/cb?code=1')).toBe(
      'https://shop.example/cb'
    );
  });

  it('drops the fragment, whatever it holds', () => {
    expect(
      sanitizeTrackedUrl('https://app.example/cb#access_token=abc&expires=1')
    ).toBe('https://app.example/cb');
    expect(sanitizeTrackedUrl('https://app.example/pricing#plans')).toBe(
      'https://app.example/pricing'
    );
    expect(sanitizeTrackedUrl('https://app.example/?tab=1#/cb?code=abc')).toBe(
      'https://app.example/?tab=1'
    );
    expect(sanitizeTrackedUrl('/x#')).toBe('/x');
  });

  it('decodes a malformed escape the way the worker parses it', () => {
    expect(sanitizeTrackedUrl('/x?q=ada%promo%40example.com&tab=1')).toBe(
      '/x?tab=1'
    );
  });

  it('keeps a literal ? in the name, as the worker parses it', () => {
    expect(
      sanitizeTrackedUrl(
        '/x?tab=1&?ref=ada%40example.com&?utm_source=ada%40example.com'
      )
    ).toBe('/x?tab=1');
  });

  it('checks a long value without slowing down', () => {
    const value = `a@${'a.'.repeat(50_000)}@`;
    const started = performance.now();
    expect(isDroppedQueryParam('q', value)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('drops parameters by value and keeps attribution ones', () => {
    expect(
      sanitizeTrackedUrl(
        '/welcome?invitee=ada%40example.com&utm_source=ada%40example.com&color=red&gclid=g1'
      )
    ).toBe('/welcome?utm_source=ada%40example.com&color=red&gclid=g1');
  });

  it('drops userinfo, with or without a scheme and with an @ inside it', () => {
    expect(sanitizeTrackedUrl('https://user:pass@app.example/x?page=2')).toBe(
      'https://app.example/x?page=2'
    );
    expect(sanitizeTrackedUrl('//user:pass@app.example/x')).toBe(
      '//app.example/x'
    );
    expect(sanitizeTrackedUrl('https://u:p@ss@app.example/x')).toBe(
      'https://app.example/x'
    );
    expect(sanitizeTrackedUrl(' https://u:p@app.example/x')).toBe(
      ' https://app.example/x'
    );
    expect(toOriginAndPath(' https://u:p@app.example/x?token=a')).toBe(
      ' https://app.example/x'
    );
    expect(sanitizeTrackedUrl('https://app.example/u/@carl')).toBe(
      'https://app.example/u/@carl'
    );
  });

  it('works on paths and named routes, and leaves plain ones alone', () => {
    expect(sanitizeTrackedUrl('/reset?token=abc&tab=1')).toBe('/reset?tab=1');
    expect(sanitizeTrackedUrl('Checkout?session_id=cs_1')).toBe('Checkout');
    expect(sanitizeTrackedUrl('/pricing')).toBe('/pricing');
  });

  it('matches a percent-encoded name', () => {
    expect(sanitizeTrackedUrl('/x?access%5Ftoken=abc&a=1')).toBe('/x?a=1');
  });

  it('is idempotent', () => {
    const url = 'https://shop.example/r?token=a&utm_source=b#access_token=c';
    expect(sanitizeTrackedUrl(sanitizeTrackedUrl(url))).toBe(
      sanitizeTrackedUrl(url)
    );
  });
});

describe('toOriginAndPath', () => {
  it('cuts a URL to origin and path', () => {
    expect(
      toOriginAndPath('https://accounts.example/oauth/authorize?code=a#x=1')
    ).toBe('https://accounts.example/oauth/authorize');
    expect(toOriginAndPath('https://user:pw@a.example/p')).toBe(
      'https://a.example/p'
    );
  });

  it('keeps app referrers that have a host', () => {
    expect(toOriginAndPath('android-app://com.google.android.gm/')).toBe(
      'android-app://com.google.android.gm/'
    );
  });

  it('leaves an empty value and drops the query of a non-URL', () => {
    expect(toOriginAndPath('')).toBe('');
    expect(toOriginAndPath('google?token=a')).toBe('google');
  });
});

describe('sanitizeReferrerName', () => {
  it('cuts a URL-valued name and keeps a label', () => {
    expect(sanitizeReferrerName('https://idp.example/cb?code=a')).toBe(
      'https://idp.example/cb'
    );
    expect(sanitizeReferrerName('summer?email')).toBe('summer?email');
    expect(sanitizeReferrerName('Google')).toBe('Google');
    expect(sanitizeReferrerName('')).toBe('');
  });
});

describe('sanitizeQueryRecord', () => {
  it('drops listed names and JWT or email values, keeps the rest', () => {
    expect(
      sanitizeQueryRecord({
        utm_source: 'x',
        token: 'a',
        session_id: 'b',
        to: 'ada@example.com',
        country_code: 'SE',
        page: 2,
      })
    ).toEqual({ utm_source: 'x', country_code: 'SE', page: 2 });
  });
});

describe('sanitizeTrackedProperties', () => {
  it('sanitizes the page URL, referrer and client-sent query, drops the hash', () => {
    expect(
      sanitizeTrackedProperties<Record<string, unknown>>('screen_view', {
        __path: 'https://shop.example/r?token=a&utm_source=mail#access_token=b',
        __referrer: 'https://idp.example/cb?code=c',
        __query: { utm_medium: 'email', reset_token: 'd' },
        __hash: '#pricing',
        plan: 'pro',
      })
    ).toEqual({
      __path: 'https://shop.example/r?utm_source=mail',
      __referrer: 'https://idp.example/cb',
      __query: { utm_medium: 'email' },
      __hash: undefined,
      plan: 'pro',
    });
  });

  it('covers the legacy unprefixed path and referrer', () => {
    expect(
      sanitizeTrackedProperties('screen_view', {
        path: '/r?token=a',
        referrer: 'https://idp.example/cb?code=c',
      })
    ).toEqual({ path: '/r', referrer: 'https://idp.example/cb' });
  });

  it('cuts the href of an outgoing link only', () => {
    expect(
      sanitizeTrackedProperties('link_out', {
        href: 'https://pay.example/checkout?session=s&ref=x',
        text: 'Pay',
      })
    ).toEqual({ href: 'https://pay.example/checkout', text: 'Pay' });
    expect(
      sanitizeTrackedProperties('custom', { href: 'https://x.example/?a=1' })
    ).toEqual({ href: 'https://x.example/?a=1' });
  });

  it('decodes a serialized Buffer URL before applying the rules', () => {
    const asBuffer = (text: string) => ({
      type: 'Buffer',
      data: [...new TextEncoder().encode(text)],
    });
    expect(
      sanitizeTrackedProperties<Record<string, unknown>>('link_out', {
        href: asBuffer('https://pay.example/checkout?session_id=s'),
        __path: asBuffer('/reset?token=a&tab=1'),
      })
    ).toEqual({ href: 'https://pay.example/checkout', __path: '/reset?tab=1' });
    expect(
      sanitizeTrackedProperties<Record<string, unknown>>('screen_view', {
        __query: asBuffer('?token=a&utm_source=mail'),
        __hash: asBuffer('#access_token=b'),
      })
    ).toEqual({ __query: { utm_source: 'mail' }, __hash: undefined });
    expect(
      sanitizeTrackedProperties<Record<string, unknown>>('screen_view', {
        __query: 'token=a',
      })
    ).toEqual({ __query: {} });
  });

  it('passes missing properties through', () => {
    expect(sanitizeTrackedProperties('x', undefined)).toBeUndefined();
  });
});
