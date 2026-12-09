import { describe, expect, mock, test } from 'bun:test';
import { OpenPanel } from './index';

const TRACKED_IDS = { deviceId: 'device-1', sessionId: 'session-1' };
const DEVICELESS_IDS = { deviceId: '', sessionId: '' };

function createSdk() {
  const sdk = new OpenPanel({ clientId: 'test-client' });
  const fetch = mock(
    async (): Promise<typeof TRACKED_IDS | null> => TRACKED_IDS
  );
  sdk.api.fetch = fetch as unknown as typeof sdk.api.fetch;
  return { sdk, fetch };
}

describe('ids from /track', () => {
  test('a track event stores the device and session it resolved to', async () => {
    const { sdk, fetch } = createSdk();

    await sdk.track('signup');

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sdk.getDeviceId()).toBe('device-1');
    expect(sdk.getSessionId()).toBe('session-1');
  });

  test('an ai event keeps the ids the other events resolved', async () => {
    const { sdk, fetch } = createSdk();
    await sdk.track('signup');
    fetch.mockResolvedValueOnce(DEVICELESS_IDS);

    await sdk.ai({ kind: 'span', traceId: 'trace-1' });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sdk.getDeviceId()).toBe('device-1');
    expect(sdk.getSessionId()).toBe('session-1');
  });

  test('a failed request keeps known ids and allows subsequent replays', async () => {
    const { sdk, fetch } = createSdk();
    await sdk.track('signup');
    fetch.mockResolvedValueOnce(null);

    await sdk.track('failed');

    expect(sdk.getDeviceId()).toBe('device-1');
    expect(sdk.getSessionId()).toBe('session-1');

    await sdk.send({
      type: 'replay',
      payload: {
        chunk_index: 0,
        events_count: 0,
        is_full_snapshot: true,
        started_at: '2026-01-01T00:00:00Z',
        ended_at: '2026-01-01T00:00:00Z',
        payload: '[]',
      },
    });

    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test('an ai event on a fresh sdk adopts no ids', async () => {
    const { sdk, fetch } = createSdk();

    await sdk.ai({ kind: 'span', traceId: 'trace-1' });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sdk.getDeviceId()).toBe('');
    expect(sdk.getSessionId()).toBe('');
  });
});

interface SentBody {
  type: string;
  payload: Record<string, unknown>;
}

function sentBodies(fetch: ReturnType<typeof createSdk>['fetch']) {
  return fetch.mock.calls.map((call) => (call as unknown[])[1] as SentBody);
}

function sentDeviceIds(fetch: ReturnType<typeof createSdk>['fetch']) {
  return sentBodies(fetch).map(
    (body) => (body.payload.properties as Record<string, unknown>)?.__deviceId
  );
}

describe('a device id the site persists', () => {
  test('every track event carries the deviceId option', async () => {
    const sdk = new OpenPanel({
      clientId: 'test-client',
      deviceId: 'cookie-1',
    });
    const fetch = mock(async () => TRACKED_IDS);
    sdk.api.fetch = fetch as unknown as typeof sdk.api.fetch;

    await sdk.track('signup');
    await sdk.revenue(10);

    expect(sentDeviceIds(fetch)).toEqual(['cookie-1', 'cookie-1']);
    expect(sdk.getDeviceId()).toBe('cookie-1');
  });

  test('an explicit __deviceId on one event wins', async () => {
    const { sdk, fetch } = createSdk();
    sdk.setDeviceId('cookie-1');

    await sdk.track('signup', { __deviceId: 'other' });
    await sdk.revenue(10, { deviceId: 'checkout-device' });

    expect(sentDeviceIds(fetch)).toEqual(['other', 'checkout-device']);
  });

  test('events queued before consent are sent with the id set at consent', async () => {
    const sdk = new OpenPanel({ clientId: 'test-client', disabled: true });
    const fetch = mock(async () => TRACKED_IDS);
    sdk.api.fetch = fetch as unknown as typeof sdk.api.fetch;

    sdk.track('screen_view');
    sdk.ai({ kind: 'span', traceId: 'trace-1' });
    expect(fetch).toHaveBeenCalledTimes(0);

    sdk.setDeviceId('cookie-1');
    sdk.ready();

    const [track, ai] = sentBodies(fetch);
    expect(
      (track?.payload.properties as Record<string, unknown>).__deviceId
    ).toBe('cookie-1');
    expect(ai?.payload.deviceId).toBe('cookie-1');
  });

  test('switching to a new id holds replay chunks until its session arrives', async () => {
    const { sdk, fetch } = createSdk();
    await sdk.track('screen_view');

    sdk.setDeviceId('cookie-1');
    sdk.send({
      type: 'replay',
      payload: {
        chunk_index: 0,
        events_count: 1,
        is_full_snapshot: true,
        started_at: '2026-12-08T00:00:00.000Z',
        ended_at: '2026-12-08T00:00:01.000Z',
        payload: '[]',
      },
    });
    expect(fetch).toHaveBeenCalledTimes(1);

    fetch.mockResolvedValue({ deviceId: 'cookie-1', sessionId: 'session-2' });
    await sdk.track('click');
    await Promise.resolve();

    const replay = sentBodies(fetch).find((body) => body.type === 'replay');
    expect(replay?.payload.sessionId).toBe('session-2');
  });

  test('replies to other types do not move a stored device to another session', async () => {
    const { sdk, fetch } = createSdk();
    sdk.setDeviceId('cookie-1');
    fetch.mockResolvedValue({
      deviceId: 'cookie-1',
      sessionId: 'cookie-session',
    });
    await sdk.track('screen_view');

    // The server resolves identify and replay to the IP and user agent device.
    fetch.mockResolvedValue({
      deviceId: 'hash-device',
      sessionId: 'hash-session',
    });
    await sdk.identify({ profileId: 'user-1', email: 'a@b.co' });
    await sdk.send({
      type: 'replay',
      payload: {
        chunk_index: 0,
        events_count: 1,
        is_full_snapshot: true,
        started_at: '2026-12-08T00:00:00.000Z',
        ended_at: '2026-12-08T00:00:01.000Z',
        payload: '[]',
        sessionId: sdk.getSessionId(),
      },
    });

    expect(sdk.getSessionId()).toBe('cookie-session');
    expect(sdk.getDeviceId()).toBe('cookie-1');
  });

  test('queued events take the id set before ready(), not the one they were queued under', async () => {
    const sdk = new OpenPanel({
      clientId: 'test-client',
      deviceId: 'cookie-a',
      disabled: true,
    });
    const fetch = mock(async () => TRACKED_IDS);
    sdk.api.fetch = fetch as unknown as typeof sdk.api.fetch;
    sdk.track('queued-for-b');
    sdk.ai({ kind: 'span', traceId: 'trace-1' });
    sdk.track('queued-without-id');

    sdk.setDeviceId('cookie-b');
    sdk.ready();
    await Promise.resolve();
    const [track, ai] = sentBodies(fetch);
    expect(
      (track?.payload.properties as Record<string, unknown>).__deviceId
    ).toBe('cookie-b');
    expect(ai?.payload.deviceId).toBe('cookie-b');

    sdk.options.disabled = true;
    sdk.track('queued-again');
    sdk.setDeviceId();
    sdk.ready();
    expect(sentDeviceIds(fetch).at(-1)).toBeUndefined();
  });

  test('a per-event device override does not become the browser session', async () => {
    const { sdk, fetch } = createSdk();
    sdk.setDeviceId('cookie-1');
    fetch.mockResolvedValue({
      deviceId: 'cookie-1',
      sessionId: 'cookie-session',
    });
    await sdk.track('screen_view');

    fetch.mockResolvedValue({ deviceId: 'other', sessionId: 'other-session' });
    await sdk.revenue(10, { deviceId: 'other' });

    expect(sdk.getSessionId()).toBe('cookie-session');
  });

  test('a reply to a request sent before setDeviceId() is not adopted', async () => {
    const { sdk, fetch } = createSdk();
    const reply = Promise.withResolvers<typeof TRACKED_IDS>();
    fetch.mockImplementationOnce(() => reply.promise);
    const inFlight = sdk.track('screen_view');

    sdk.setDeviceId('cookie-1');
    reply.resolve(TRACKED_IDS);
    await inFlight;

    expect(sdk.getSessionId()).toBe('');
    expect(sdk.getDeviceId()).toBe('cookie-1');
  });

  test('removing the id drops its device and session', async () => {
    const { sdk, fetch } = createSdk();
    sdk.setDeviceId('cookie-1');
    fetch.mockResolvedValue({
      deviceId: 'cookie-1',
      sessionId: 'cookie-session',
    });
    await sdk.track('screen_view');

    sdk.setDeviceId();

    expect(sdk.getDeviceId()).toBe('');
    expect(sdk.getSessionId()).toBe('');
  });

  test('setDeviceId() without an id keeps a cookieless session', async () => {
    const { sdk } = createSdk();
    await sdk.track('screen_view');

    sdk.setDeviceId();

    expect(sdk.getSessionId()).toBe('session-1');
  });

  test('the filter sees the stored device id, also on queued events', async () => {
    const sdk = new OpenPanel({
      clientId: 'test-client',
      disabled: true,
      filter: (payload) =>
        !(
          payload.type === 'track' &&
          payload.payload.properties?.__deviceId === 'excluded'
        ),
    });
    const fetch = mock(async () => TRACKED_IDS);
    sdk.api.fetch = fetch as unknown as typeof sdk.api.fetch;
    sdk.track('queued');

    sdk.setDeviceId('excluded');
    sdk.ready();
    await sdk.track('live');

    expect(fetch).toHaveBeenCalledTimes(0);
  });

  test('persisting the id the server already resolved keeps the session', async () => {
    const { sdk } = createSdk();
    await sdk.track('screen_view');

    sdk.setDeviceId(sdk.getDeviceId());

    expect(sdk.getSessionId()).toBe('session-1');
  });

  test('clear() keeps the persisted id and setDeviceId() without one drops it', async () => {
    const { sdk, fetch } = createSdk();
    sdk.setDeviceId('cookie-1');

    sdk.clear();
    await sdk.track('after-logout');
    sdk.setDeviceId();
    await sdk.track('after-withdraw');

    expect(sentDeviceIds(fetch)).toEqual(['cookie-1', undefined]);
  });
});
