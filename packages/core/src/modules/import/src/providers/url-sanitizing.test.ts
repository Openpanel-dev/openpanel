// Imported events go through the same URL rules as tracked ones: no secret
// query parameters, no parameter-carrying fragments, referrers cut to origin
// and path.
import { describe, expect, it } from 'bun:test';
import { AmplitudeProvider } from './amplitude';
import { MixpanelProvider } from './mixpanel';
import { UmamiProvider } from './umami';

const PAGE_URL =
  'https://shop.example/checkout/success?session_id=cs_SENTINEL&utm_source=mail#access_token=SENTINEL_FRAGMENT';
const REFERRER = 'https://accounts.example/oauth/authorize?code=SENTINEL_CODE';

describe('importers strip URL credentials', () => {
  it('mixpanel', () => {
    const provider = new MixpanelProvider('pid', {
      from: '2025-01-01',
      to: '2025-01-02',
      serviceAccount: 'sa',
      serviceSecret: 'ss',
      projectId: '123',
      provider: 'mixpanel',
      type: 'api',
      mapScreenViewProperty: undefined,
    });

    const event = provider.transformEvent({
      event: '$mp_web_page_view',
      properties: {
        time: 1_746_097_970,
        distinct_id: '$device:123',
        $device_id: '123',
        $current_url: PAGE_URL,
        $initial_referrer: REFERRER,
        mp_lib: 'web',
      },
    });

    expect(JSON.stringify(event)).not.toContain('SENTINEL');
    expect(event.properties['__query.utm_source']).toBe('mail');
    expect(event.referrer).toBe('https://accounts.example/oauth/authorize');
  });

  it('amplitude', () => {
    const provider = new AmplitudeProvider('pid', {
      provider: 'amplitude',
      type: 'api',
      apiKey: 'k',
      secretKey: 's',
      from: '2025-01-01',
      to: '2025-01-02',
    });

    const event = provider.transformEvent({
      event_type: '[Amplitude] Page Viewed',
      event_properties: { page_url: PAGE_URL, referrer: REFERRER },
      user_properties: {},
      device_id: 'd1',
      event_time: '2025-01-01 10:00:00.000000',
      platform: 'Web',
    });

    expect(JSON.stringify(event)).not.toContain('SENTINEL');
    expect(event.properties['__query.utm_source']).toBe('mail');
    expect(event.referrer).toBe('https://accounts.example/oauth/authorize');
  });

  it('umami', () => {
    const provider = new UmamiProvider('pid', {
      provider: 'umami',
      type: 'file',
      fileUrl: 'https://files.example/export.csv',
      projectMapper: [],
    });

    const event = provider.transformEvent({
      event_type: 1,
      event_name: '',
      created_at: new Date('2025-01-01T10:00:00Z'),
      event_id: 'e1',
      session_id: 's1',
      website_id: 'w1',
      hostname: 'shop.example',
      url_path: '/checkout/success',
      url_query: '?session_id=cs_SENTINEL&utm_source=mail',
    } as Parameters<UmamiProvider['transformEvent']>[0]);

    expect(JSON.stringify(event)).not.toContain('SENTINEL');
    expect(event.properties['__query.utm_source']).toBe('mail');
  });

  it('mixpanel: an uppercase scheme, a named route and the utm workaround', () => {
    const provider = new MixpanelProvider('pid', {
      from: '2025-01-01',
      to: '2025-01-02',
      serviceAccount: 'sa',
      serviceSecret: 'ss',
      projectId: '123',
      provider: 'mixpanel',
      type: 'api',
      mapScreenViewProperty: undefined,
    });

    const event = provider.transformEvent({
      event: 'callback',
      properties: {
        time: 1_746_097_970,
        distinct_id: '$device:123',
        $device_id: '123',
        $current_url: 'HTTPS://shop.example/callback?token=SENTINEL_UPPER',
        utm_source: 'token=SENTINEL_UTM&utm_medium=mail',
        mp_lib: 'web',
      },
    });

    expect(JSON.stringify(event)).not.toContain('SENTINEL');
    expect(event.properties['__query.utm_medium']).toBe('mail');
  });

  it('amplitude: a named route', () => {
    const provider = new AmplitudeProvider('pid', {
      provider: 'amplitude',
      type: 'api',
      apiKey: 'k',
      secretKey: 's',
      from: '2025-01-01',
      to: '2025-01-02',
    });

    const event = provider.transformEvent({
      event_type: 'screen',
      event_properties: { page_url: 'Checkout?session_id=SENTINEL_ROUTE' },
      user_properties: {},
      device_id: 'd1',
      event_time: '2025-01-01 10:00:00.000000',
      platform: 'iOS',
    });

    expect(JSON.stringify(event)).not.toContain('SENTINEL');
    expect(event.path).toBe('Checkout');
  });

  it('umami: the referrer query', () => {
    const provider = new UmamiProvider('pid', {
      provider: 'umami',
      type: 'file',
      fileUrl: 'https://files.example/export.csv',
      projectMapper: [],
    });

    const event = provider.transformEvent({
      event_type: 1,
      event_name: '',
      created_at: new Date('2025-01-01T10:00:00Z'),
      event_id: 'e1',
      session_id: 's1',
      website_id: 'w1',
      hostname: 'shop.example',
      url_path: '/x',
      referrer_domain: 'accounts.example',
      referrer_path: '/oauth/authorize?code=SENTINEL_REFERRER',
    } as Parameters<UmamiProvider['transformEvent']>[0]);

    expect(JSON.stringify(event)).not.toContain('SENTINEL');
    expect(event.referrer).toBe('https://accounts.example/oauth/authorize');
  });

  it('amplitude and mixpanel: the mapped screen-view property in the properties', () => {
    const amplitude = new AmplitudeProvider('pid', {
      provider: 'amplitude',
      type: 'api',
      apiKey: 'k',
      secretKey: 's',
      from: '2025-01-01',
      to: '2025-01-02',
      mapScreenViewProperty: 'screenUrl',
    });
    const mixpanel = new MixpanelProvider('pid', {
      from: '2025-01-01',
      to: '2025-01-02',
      serviceAccount: 'sa',
      serviceSecret: 'ss',
      projectId: '123',
      provider: 'mixpanel',
      type: 'api',
      mapScreenViewProperty: 'screenUrl',
    });

    const fromAmplitude = amplitude.transformEvent({
      event_type: 'screen',
      event_properties: { screenUrl: '/reset?token=SENTINEL_MAPPED&tab=1' },
      user_properties: {},
      device_id: 'd1',
      event_time: '2025-01-01 10:00:00.000000',
      platform: 'iOS',
    });
    const fromMixpanel = mixpanel.transformEvent({
      event: 'screen',
      properties: {
        time: 1_746_097_970,
        distinct_id: '$device:123',
        $device_id: '123',
        screenUrl: '/reset?token=SENTINEL_MAPPED&tab=1',
      },
    });

    for (const event of [fromAmplitude, fromMixpanel]) {
      expect(JSON.stringify(event)).not.toContain('SENTINEL');
      expect(event.path).toBe('/reset?tab=1');
    }
  });

  it('amplitude and mixpanel: the href of an outgoing link', () => {
    const amplitude = new AmplitudeProvider('pid', {
      provider: 'amplitude',
      type: 'api',
      apiKey: 'k',
      secretKey: 's',
      from: '2025-01-01',
      to: '2025-01-02',
    });
    const mixpanel = new MixpanelProvider('pid', {
      from: '2025-01-01',
      to: '2025-01-02',
      serviceAccount: 'sa',
      serviceSecret: 'ss',
      projectId: '123',
      provider: 'mixpanel',
      type: 'api',
      mapScreenViewProperty: undefined,
    });
    const href = 'https://pay.example/checkout?session_id=SENTINEL_HREF';

    const fromAmplitude = amplitude.transformEvent({
      event_type: 'link_out',
      event_properties: { href },
      user_properties: {},
      device_id: 'd1',
      event_time: '2025-01-01 10:00:00.000000',
      platform: 'Web',
    });
    const fromMixpanel = mixpanel.transformEvent({
      event: 'link_out',
      properties: {
        time: 1_746_097_970,
        distinct_id: '$device:123',
        $device_id: '123',
        href,
      },
    });

    const fromAmplitudeBuffer = amplitude.transformEvent({
      event_type: 'link_out',
      event_properties: {
        href: { type: 'Buffer', data: [...new TextEncoder().encode(href)] },
      },
      user_properties: {},
      device_id: 'd1',
      event_time: '2025-01-01 10:00:00.000000',
      platform: 'Web',
    });

    for (const event of [fromAmplitude, fromMixpanel, fromAmplitudeBuffer]) {
      expect(event.name).toBe('link_out');
      expect(event.properties.href).toBe('https://pay.example/checkout');
    }
  });
});
