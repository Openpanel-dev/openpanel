/**
 * Tests for: - getOverrideDeviceId — the guard around a track event's
 * caller-supplied `__deviceId` (it becomes a Redis key segment, a BullMQ jobId
 * and a ClickHouse device_id, so it must be trimmed, non-empty, and
 * length-bounded). - handleReplay — replay files a chunk under the session id
 * the SDK echoes back; it needs no device resolution and trusts the client-sent
 * session id. - ingestTrack — the single events transport: every tracked event
 * goes to Kafka via the injected producer, with no branch and no fallback
 * queue.
 *
 * Geo/ASN and the salts are still module-level, so those keep a
 * `mock.module` (unhoisted, hence the `await import` in `beforeAll`).
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from 'bun:test';
import { testCoreConfig } from '../../../test/config-fixture';
import type { Buffers } from '../../buffers/create-buffers';
import type { GeoLocation } from '../../clients/geo';
import type { IReplayPayload, ITrackHandlerPayload } from './ingest.constants';

const getGeoLocation = mock(
  async (): Promise<GeoLocation> => ({
    country: 'SE',
    city: 'Stockholm',
    region: 'AB',
    longitude: 18,
    latitude: 59,
  })
);
const getAsnInfo = mock(async (_ip?: string) => ({
  asn: undefined,
  org: undefined,
  isHosting: false,
}));
const getSalts = mock(async (_deps: unknown) => ({
  current: 'salt-current',
  previous: 'salt-previous',
}));
const identifyProfile = mock(async () => undefined);
const upsertProfile = mock(async () => undefined);
const getProfileById = mock(async () => null);

mock.module('../../clients/geo', () => ({ getGeoLocation, getAsnInfo }));

let getOverrideDeviceId: typeof import('./ingest.service').getOverrideDeviceId;
let getTimestamp: typeof import('./ingest.service').getTimestamp;
let getPropertyTimestamp: typeof import('./ingest.service').getPropertyTimestamp;
let getUserDefinedTimestamp: typeof import('./ingest.service').getUserDefinedTimestamp;
let handleReplay: typeof import('./ingest.service').handleReplay;
let ingestTrack: typeof import('./ingest.service').ingestTrack;

// The profile module is spread and then overridden by name: event.service
// imports more of profile.service than ingest.service does. Overriding
// `identifyProfile` (not just `upsertProfile`) is what keeps the identify path
// off Postgres and the profile buffer — profile.service calls its own local
// `upsertProfile`, not the exported binding.
//
// Ingest.service.ts calls salt.service.ts's module-scope `getSalts` with the
// scope it holds, so that is the specifier mocked here, spread-actual like the
// rest.
let realSaltService: typeof import('../salt/salt.service');
beforeAll(async () => {
  const profile = await import('../profile/profile.service');
  mock.module('../profile/profile.service', () => ({
    ...profile,
    identifyProfile,
    upsertProfile,
    getProfileById,
  }));
  realSaltService = { ...(await import('../salt/salt.service')) };
  mock.module('../salt/salt.service', () => ({
    ...realSaltService,
    getSalts,
  }));
  ({
    getOverrideDeviceId,
    getPropertyTimestamp,
    getTimestamp,
    getUserDefinedTimestamp,
    handleReplay,
    ingestTrack,
  } = await import('./ingest.service'));
});

afterAll(() => {
  mock.module('../salt/salt.service', () => realSaltService);
});

const track = (properties?: Record<string, unknown>): ITrackHandlerPayload =>
  ({
    type: 'track',
    payload: { name: 'page_view', properties },
  }) as ITrackHandlerPayload;

// Back-dating is documented and deliberate, so the guard here is a FLOOR, not
// a window: historical imports must keep working, and only values that cannot
// be a real event time fall back to the server clock.
describe('getTimestamp', () => {
  const ARRIVED_AT = Date.UTC(2026, 8, 27, 12, 0, 0);
  const withTimestamp = (value: unknown) =>
    getTimestamp(
      ARRIVED_AT,
      getUserDefinedTimestamp(track({ __timestamp: value }))
    );

  it('keeps an old but plausible timestamp, so imports still work', () => {
    const result = withTimestamp('2020-01-01T00:00:00.000Z');
    expect(result.timestamp).toBe(Date.UTC(2020, 0, 1));
    expect(result.isTimestampFromThePast).toBe(true);
  });

  it('keeps a real epoch-millisecond value', () => {
    const epochMs = Date.UTC(2024, 0, 15, 10, 30, 0);
    expect(withTimestamp(epochMs).timestamp).toBe(epochMs);
  });

  it('falls back to the server clock for a value that lands in 1970', () => {
    // `new Date(12345)` is 1970-01-01T00:00:12.345Z. One such row once reached
    // ClickHouse and every WITH FILL series then began there.
    expect(withTimestamp(12_345).timestamp).toBe(ARRIVED_AT);
    expect(withTimestamp(0).timestamp).toBe(ARRIVED_AT);
  });

  it('still falls back for garbage and for the future', () => {
    expect(withTimestamp('not a date').timestamp).toBe(ARRIVED_AT);
    expect(withTimestamp(ARRIVED_AT + 10 * 60 * 1000).timestamp).toBe(
      ARRIVED_AT
    );
  });

  it('leaves a recent timestamp alone', () => {
    const recent = ARRIVED_AT - 60 * 1000;
    const result = withTimestamp(new Date(recent).toISOString());
    expect(result.timestamp).toBe(recent);
    expect(result.isTimestampFromThePast).toBe(false);
  });

  it('reads an ai payload back-date from its own field', () => {
    const at = '2024-01-15T10:30:00.000Z';
    const body = {
      type: 'ai',
      payload: { kind: 'span', traceId: 'trace-1', timestamp: at },
    } as ITrackHandlerPayload;
    expect(
      getTimestamp(ARRIVED_AT, getUserDefinedTimestamp(body)).timestamp
    ).toBe(Date.parse(at));
  });

  it('a legacy body that looks like an ai payload still back-dates by properties', () => {
    const at = '2024-01-15T10:30:00.000Z';
    const legacyBody = {
      kind: 'span',
      traceId: 'trace-1',
      properties: { __timestamp: at },
    };
    expect(
      getTimestamp(ARRIVED_AT, getPropertyTimestamp(legacyBody)).timestamp
    ).toBe(Date.parse(at));
    expect(
      getTimestamp(ARRIVED_AT, getPropertyTimestamp('garbage')).timestamp
    ).toBe(ARRIVED_AT);
  });
});

describe('getOverrideDeviceId', () => {
  it('returns a trimmed device id', () => {
    expect(getOverrideDeviceId(track({ __deviceId: '  cookie-abc  ' }))).toBe(
      'cookie-abc'
    );
  });

  it('returns the device id as-is when already clean', () => {
    expect(getOverrideDeviceId(track({ __deviceId: 'cookie-abc' }))).toBe(
      'cookie-abc'
    );
  });

  it('ignores empty / whitespace-only values', () => {
    expect(getOverrideDeviceId(track({ __deviceId: '' }))).toBeUndefined();
    expect(getOverrideDeviceId(track({ __deviceId: '   ' }))).toBeUndefined();
  });

  it('ignores non-string values', () => {
    expect(getOverrideDeviceId(track({ __deviceId: 123 }))).toBeUndefined();
    expect(getOverrideDeviceId(track({}))).toBeUndefined();
    expect(getOverrideDeviceId(track(undefined))).toBeUndefined();
  });

  it('ignores pathologically long values (cap is 64)', () => {
    expect(
      getOverrideDeviceId(track({ __deviceId: 'x'.repeat(65) }))
    ).toBeUndefined();
    expect(getOverrideDeviceId(track({ __deviceId: 'x'.repeat(64) }))).toBe(
      'x'.repeat(64)
    );
  });

  it('returns undefined for non-track payload types', () => {
    expect(
      getOverrideDeviceId({
        type: 'identify',
        payload: { profileId: 'p1', properties: { __deviceId: 'cookie' } },
      } as ITrackHandlerPayload)
    ).toBeUndefined();
  });
});

const chunk = (): IReplayPayload => ({
  chunk_index: 0,
  events_count: 1,
  is_full_snapshot: true,
  started_at: '2026-06-08T12:00:00.000Z',
  ended_at: '2026-06-08T12:00:01.000Z',
  payload: '[]',
});

describe('handleReplay', () => {
  it('files the chunk under the session id provided by the caller', async () => {
    const add = mock((_row: Record<string, unknown>) => Promise.resolve());

    const failure = await handleReplay(
      chunk(),
      { projectId: 'proj-1', sessionId: 'sess-issued-123' },
      { add } as unknown as Buffers['replay']
    );

    expect(failure).toBeNull();
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0]?.[0]).toMatchObject({
      project_id: 'proj-1',
      session_id: 'sess-issued-123',
    });
  });

  it('refuses the chunk when the session id is missing', async () => {
    const add = mock(async () => undefined);

    const failure = await handleReplay(
      chunk(),
      { projectId: 'proj-1', sessionId: undefined },
      { add } as unknown as Buffers['replay']
    );

    expect(failure).toEqual({ status: 'replay-missing-session-id' });
    expect(add).not.toHaveBeenCalled();
  });
});

const PROJECT_ID = 'proj-kafka';
const DEVICE_ID = 'device-kafka-1';

const getExistingSessions = mock(
  async (_projectId: string, deviceIds: string[]) => deviceIds.map(() => null)
);

const transport = (
  produceIncomingEvent: ReturnType<typeof mock>
): Parameters<typeof ingestTrack>[1] =>
  ({
    buffers: {
      session: { getExistingSessions },
      replay: { add: mock(async () => undefined) },
      group: { add: mock(async () => undefined) },
    },
    produceIncomingEvent,
    deps: { buffers: {}, config: testCoreConfig() },
  }) as unknown as Parameters<typeof ingestTrack>[1];

const request = (body: ITrackHandlerPayload) => ({
  projectId: PROJECT_ID,
  clientIp: '1.2.3.4',
  clientSecretAuth: false,
  timestamp: new Date('2026-06-08T12:00:00.000Z').getTime(),
  headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Chrome/148.0.0.0' },
  body,
});

describe('ingestTrack — events transport', () => {
  beforeEach(() => {
    getExistingSessions.mockClear();
    identifyProfile.mockClear();
  });

  it('produces every tracked event to Kafka — the only transport', async () => {
    const produce = mock(async () => undefined);

    await ingestTrack(
      request({
        type: 'track',
        payload: { name: 'page_view', properties: { __deviceId: DEVICE_ID } },
      } as ITrackHandlerPayload),
      transport(produce)
    );

    expect(produce).toHaveBeenCalledTimes(1);
    const [queueData, partitionKey] = produce.mock.calls[0] as unknown as [
      Record<string, unknown>,
      string,
    ];
    expect(queueData).toMatchObject({
      projectId: PROJECT_ID,
      deviceId: DEVICE_ID,
      event: { name: 'page_view' },
    });
    // Browser events partition on the device id, which is what preserves
    // per-device mutual exclusion in the consumer.
    expect(partitionKey).toBe(DEVICE_ID);
  });

  it('tidies the page URL and referrer before the event is produced', async () => {
    const produce = mock(async () => undefined);

    await ingestTrack(
      request({
        type: 'track',
        payload: {
          name: 'screen_view',
          properties: {
            __deviceId: DEVICE_ID,
            __path:
              'https://shop.example/checkout?session_id=cs_SENTINEL&utm_source=mail#access_token=SENTINEL_FRAGMENT',
            __referrer:
              'https://accounts.example/oauth/authorize?code=SENTINEL_CODE',
          },
        },
      } as ITrackHandlerPayload),
      transport(produce)
    );

    const [queueData] = produce.mock.calls[0] as unknown as [
      { event: { properties: Record<string, unknown> } },
    ];
    expect(JSON.stringify(queueData)).not.toContain('SENTINEL');
    expect(queueData.event.properties).toMatchObject({
      __path: 'https://shop.example/checkout?utm_source=mail',
      __referrer: 'https://accounts.example/oauth/authorize',
    });
  });

  it('surfaces a produce failure instead of falling back to another queue', async () => {
    const produce = mock(() => Promise.reject(new Error('kafka unavailable')));

    await expect(
      ingestTrack(
        request({
          type: 'track',
          payload: { name: 'page_view', properties: { __deviceId: DEVICE_ID } },
        } as ITrackHandlerPayload),
        transport(produce)
      )
    ).rejects.toThrow('kafka unavailable');

    expect(produce).toHaveBeenCalledTimes(1);
  });

  it('does not produce for non-event payload types', async () => {
    const produce = mock(async () => undefined);

    await ingestTrack(
      request({
        type: 'identify',
        payload: { profileId: 'p1', properties: {} },
      } as ITrackHandlerPayload),
      transport(produce)
    );

    expect(produce).not.toHaveBeenCalled();
    expect(identifyProfile).toHaveBeenCalledTimes(1);
  });
});

// `__identify` has no body schema, and what it carries lands in the shared
// profile buffer and in the event's profile id.
describe('ingestTrack — __identify', () => {
  beforeEach(() => {
    identifyProfile.mockClear();
  });

  const trackWithIdentify = async (identify: unknown, profileId?: string) => {
    const produce = mock(async () => undefined);
    await ingestTrack(
      request({
        type: 'track',
        payload: {
          name: 'page_view',
          profileId,
          properties: { __deviceId: DEVICE_ID, __identify: identify },
        },
      } as ITrackHandlerPayload),
      transport(produce)
    );
    const [queueData] = produce.mock.calls[0] as unknown as [
      { event: { profileId?: unknown } },
    ];
    return queueData.event.profileId;
  };

  it('drops fields of the wrong type or size and keeps the rest', async () => {
    await trackWithIdentify({
      profileId: 'user-1',
      firstName: 'Ada',
      lastName: { nested: true },
      email: ['a@b.co'],
      avatar: 'x'.repeat(5000),
      properties: ['not', 'a', 'record'],
      groups: ['smuggled'],
    });

    expect(identifyProfile).toHaveBeenCalledTimes(1);
    const [, , identity] = identifyProfile.mock.calls[0] as unknown as [
      unknown,
      string,
      Record<string, unknown>,
    ];
    expect(identity).toEqual({
      profileId: 'user-1',
      firstName: 'Ada',
      lastName: undefined,
      email: undefined,
      avatar: undefined,
      properties: undefined,
    });
  });

  it('ignores an identity without a usable profile id', async () => {
    for (const identify of [{ profileId: { id: 1 } }, 'user-1', null, {}]) {
      identifyProfile.mockClear();
      const eventProfileId = await trackWithIdentify(identify, 'fallback');
      expect([identify, eventProfileId]).toEqual([identify, 'fallback']);
      expect(identifyProfile).not.toHaveBeenCalled();
    }
  });
});

describe('ingestTrack geolocation opt-out', () => {
  it.each([
    'track',
    'identify',
  ] as const)('omits location for %s when __geo is false', async (type) => {
    const produce = mock(async (_payload: unknown) => undefined);
    identifyProfile.mockClear();
    getGeoLocation.mockClear();
    const body: ITrackHandlerPayload =
      type === 'track'
        ? { type, payload: { name: 'purchase', properties: { __geo: false } } }
        : {
            type,
            payload: { profileId: 'user-1', properties: { __geo: false } },
          };
    await ingestTrack(request(body), transport(produce));
    expect(getGeoLocation).not.toHaveBeenCalled();
    if (type === 'track') {
      expect(produce.mock.calls[0]?.[0]).toHaveProperty(
        'geo.country',
        undefined
      );
    } else {
      expect(identifyProfile).toHaveBeenCalledWith(
        expect.anything(),
        PROJECT_ID,
        expect.anything(),
        expect.objectContaining({
          geo: expect.objectContaining({ country: undefined }),
        })
      );
    }
  });
});

describe('geolocation defaults and identity', () => {
  it.each([
    undefined,
    true,
    'false',
    null,
    0,
  ])('keeps lookup enabled for %j', async (value) => {
    getGeoLocation.mockClear();
    const produce = mock(async (_payload: unknown) => undefined);
    await ingestTrack(request(track({ __geo: value })), transport(produce));
    expect(getGeoLocation).toHaveBeenCalledTimes(1);
    expect(produce.mock.calls[0]?.[0]).toHaveProperty('geo.country', 'SE');
  });
  it('preserves identity and ASN detection when location is disabled', async () => {
    const produce = mock(async (_payload: unknown) => undefined);
    const baseline = await ingestTrack(request(track()), transport(produce));
    getAsnInfo.mockClear();
    const result = await ingestTrack(
      request(track({ __geo: false })),
      transport(produce)
    );
    expect(result).toEqual(baseline);
    expect(getAsnInfo).toHaveBeenCalledTimes(1);
    expect(getAsnInfo).toHaveBeenCalledWith('1.2.3.4');
    expect(produce.mock.calls[1]?.[0]).not.toHaveProperty(
      'event.properties.__geo'
    );
  });
});

describe('geolocation opt-out with attached identification', () => {
  it('omits location from __identify and consumes the control property', async () => {
    identifyProfile.mockClear();
    getGeoLocation.mockClear();
    const produce = mock(async (_payload: unknown) => undefined);
    await ingestTrack(
      request(
        track({
          __geo: false,
          __identify: { profileId: 'attached-user', firstName: 'Ada' },
        })
      ),
      transport(produce)
    );
    expect(getGeoLocation).not.toHaveBeenCalled();
    expect(identifyProfile).toHaveBeenCalledTimes(1);
    expect(identifyProfile).toHaveBeenCalledWith(
      expect.anything(),
      PROJECT_ID,
      expect.objectContaining({ profileId: 'attached-user' }),
      expect.objectContaining({
        geo: expect.objectContaining({ country: undefined, city: undefined }),
      })
    );
    expect(produce.mock.calls[0]?.[0]).not.toHaveProperty(
      'event.properties.__geo'
    );
  });
});

describe('ingestTrack — reserved property keys', () => {
  // JSON.parse, as the request body is, so `__proto__` stays an own key.
  const PROPERTIES_WITH_RESERVED_KEYS = JSON.parse(`{
    "__deviceId": "${DEVICE_ID}",
    "kept": "x",
    "constructor": "{\\"prototype\\":{\\"x\\":\\"y\\"}}",
    "prototype": "x",
    "__proto__": { "x": "y" },
    "constructor.prototype.x": "y",
    "a.__proto__.x": "y",
    "nested": { "kept": "x", "constructor": { "prototype": "x" } },
    "list": [{ "kept": "x", "__proto__": "x" }]
  }`);
  const KEPT = {
    kept: 'x',
    nested: { kept: 'x' },
    list: [{ kept: 'x' }],
  };

  beforeEach(() => {
    identifyProfile.mockClear();
  });

  it('drops them from a tracked event at every depth and keeps the event', async () => {
    const produce = mock(async () => undefined);

    const outcome = await ingestTrack(
      request({
        type: 'track',
        payload: {
          name: 'page_view',
          properties: PROPERTIES_WITH_RESERVED_KEYS,
        },
      } as ITrackHandlerPayload),
      transport(produce)
    );

    expect(outcome.status).toBe('ok');
    const [queueData] = produce.mock.calls[0] as unknown as [
      { event: { properties: Record<string, unknown> } },
    ];
    expect(queueData.event.properties).toMatchObject(KEPT);
    const keys = Object.keys(queueData.event.properties);
    expect(keys).not.toContain('constructor');
    expect(keys).not.toContain('prototype');
    expect(keys).not.toContain('__proto__');
    expect(keys).not.toContain('constructor.prototype.x');
    expect(keys).not.toContain('a.__proto__.x');
  });

  it('drops them from an identify', async () => {
    await ingestTrack(
      request({
        type: 'identify',
        payload: {
          profileId: 'user-1',
          properties: PROPERTIES_WITH_RESERVED_KEYS,
        },
      } as ITrackHandlerPayload),
      transport(mock(async () => undefined))
    );

    const [, , payload] = identifyProfile.mock.calls[0] as unknown as [
      unknown,
      unknown,
      { properties: Record<string, unknown> },
    ];
    expect(payload.properties).toEqual({
      __deviceId: DEVICE_ID,
      ...KEPT,
    });
  });

  it('drops them from a group', async () => {
    const groupTransport = transport(mock(async () => undefined));

    await ingestTrack(
      request({
        type: 'group',
        payload: {
          id: 'org-1',
          type: 'company',
          name: 'Org',
          properties: PROPERTIES_WITH_RESERVED_KEYS,
        },
      } as ITrackHandlerPayload),
      groupTransport
    );

    const add = groupTransport.buffers.group.add as ReturnType<typeof mock>;
    const [group] = add.mock.calls[0] as unknown as [
      { properties: Record<string, unknown> },
    ];
    expect(group.properties).toEqual({ __deviceId: DEVICE_ID, ...KEPT });
  });

  it('refuses an increment or decrement of a reserved property path', async () => {
    for (const type of ['increment', 'decrement'] as const) {
      const outcome = await ingestTrack(
        request({
          type,
          payload: { profileId: 'user-1', property: 'a.constructor.b' },
        } as ITrackHandlerPayload),
        transport(mock(async () => undefined))
      );
      expect(outcome).toEqual({ status: 'profile-property-reserved' });
    }
  });
});
