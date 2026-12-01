import { describe, expect, it } from 'bun:test';
import {
  isSecretQueryParam,
  sanitizeQueryRecord,
  sanitizeReferrerName,
  sanitizeTrackedProperties,
  sanitizeTrackedUrl,
  sanitizeUrlFragment,
  toOriginAndPath,
} from './tracked-url';

describe('isSecretQueryParam', () => {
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
  ])('drops %s', (name) => {
    expect(isSecretQueryParam(name)).toBe(true);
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
    'state',
    'tab',
    'id',
    'monkey',
  ])('keeps %s', (name) => {
    expect(isSecretQueryParam(name)).toBe(false);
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
      'https://shop.example/cb?state=s'
    );
    expect(sanitizeTrackedUrl('https://shop.example/cb?code=1')).toBe(
      'https://shop.example/cb'
    );
  });

  it('drops a fragment that carries parameters and keeps a plain anchor', () => {
    expect(
      sanitizeTrackedUrl('https://app.example/cb#access_token=abc&expires=1')
    ).toBe('https://app.example/cb');
    expect(sanitizeTrackedUrl('https://app.example/pricing#plans')).toBe(
      'https://app.example/pricing#plans'
    );
  });

  it('keeps a hash route but not its parameters', () => {
    expect(sanitizeTrackedUrl('https://app.example/#/cb?code=abc')).toBe(
      'https://app.example/#/cb'
    );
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

describe('sanitizeUrlFragment', () => {
  it('keeps anchors and routes, drops parameters', () => {
    expect(sanitizeUrlFragment('#pricing')).toBe('#pricing');
    expect(sanitizeUrlFragment('#/settings?tab=1')).toBe('#/settings');
    expect(sanitizeUrlFragment('#access_token=a')).toBe('');
    expect(sanitizeUrlFragment('#')).toBe('');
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
  it('drops secret names and keeps the rest', () => {
    expect(
      sanitizeQueryRecord({ utm_source: 'x', token: 'a', session_id: 'b' })
    ).toEqual({ utm_source: 'x' });
  });
});

describe('sanitizeTrackedProperties', () => {
  it('sanitizes the page URL, referrer and client-sent query and hash', () => {
    expect(
      sanitizeTrackedProperties<Record<string, unknown>>('screen_view', {
        __path: 'https://shop.example/r?token=a&utm_source=mail#access_token=b',
        __referrer: 'https://idp.example/cb?code=c',
        __query: { utm_medium: 'email', reset_token: 'd' },
        __hash: '#id_token=e',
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
