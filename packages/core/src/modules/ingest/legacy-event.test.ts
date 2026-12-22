/**
 * Tests for the legacy `POST /event` compat route: the route is KEPT,
 * produces to Kafka exactly like /track, and is measured per client so a
 * future removal decision has data.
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
import type { ServiceDeps } from '../../services';
import type { DeprecatedPostEventPayload } from './ingest.constants';
import type { IncomingEventPayload } from './src/incoming-event';
import {
  legacyEventRequestsTotal,
  recordLegacyEventRequest,
} from './src/ingest.metrics';

const PROJECT_ID = 'legacy-event-project';
const CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CLIENT_ID = '22222222-2222-4222-8222-222222222222';
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const getGeoLocation = mock(
  async (): Promise<GeoLocation> => ({
    country: 'SE',
    city: 'Stockholm',
    region: 'AB',
    longitude: 18,
    latitude: 59,
  })
);
const getAsnInfo = mock(async () => ({
  asn: 1234,
  org: 'Example ISP',
  isHosting: false,
}));
const getSalts = mock(async (_deps: unknown) => ({
  current: 'salt-current',
  previous: 'salt-previous',
}));

mock.module('../../clients/geo', () => ({ getGeoLocation, getAsnInfo }));

let ingestLegacyEvent: typeof import('./ingest.service').ingestLegacyEvent;

// Ingest.service.ts calls salt.service.ts's module-scope `getSalts` with the
// scope it holds, so that is the specifier mocked here — spread-actual like
// everywhere else this module is overridden.
let realSaltService: typeof import('../salt/salt.service');
beforeAll(async () => {
  realSaltService = { ...(await import('../salt/salt.service')) };
  mock.module('../salt/salt.service', () => ({
    ...realSaltService,
    getSalts,
  }));
  ({ ingestLegacyEvent } = await import('./ingest.service'));
});

afterAll(() => {
  mock.module('../salt/salt.service', () => realSaltService);
});

const produced: { payload: IncomingEventPayload; partitionKey: string }[] = [];
const produceIncomingEvent = async (
  payload: IncomingEventPayload,
  partitionKey: string
) => {
  produced.push({ payload, partitionKey });
};

// The legacy route resolves a device id, which is the only buffer read on
// this path (`getExistingSessions`, one read for both salt candidates).
const buffers = {
  session: {
    getExistingSessions: async (_projectId: string, deviceIds: string[]) =>
      deviceIds.map(() => null),
  },
  replay: {},
  group: {},
} as unknown as Buffers;

// The legacy route produces to Kafka and never touches Postgres/ClickHouse;
// `deps` is on `IngestTransport` for the profile writes /track makes.
const transportDeps = {
  buffers,
  config: testCoreConfig(),
} as unknown as ServiceDeps;

const legacyBody = (
  overrides: Partial<DeprecatedPostEventPayload> = {}
): DeprecatedPostEventPayload => ({
  name: 'legacy_event',
  timestamp: new Date('2026-01-01T00:00:00.000Z').toISOString(),
  properties: { __referrer: '', foo: 'bar' },
  ...overrides,
});

const requestTimestamp = Date.now();

const makeRequest = (projectId: string | null = PROJECT_ID) => ({
  projectId,
  clientIp: '203.0.113.10',
  headers: { 'user-agent': 'Mozilla/5.0 (Macintosh)' },
  clientSecretAuth: false,
  timestamp: requestTimestamp,
  body: legacyBody(),
});

const counterValue = async (clientId: string) => {
  const { values } = await legacyEventRequestsTotal.get();
  return (
    values.find((value) => value.labels.client_id === clientId)?.value ?? 0
  );
};

beforeEach(() => {
  produced.length = 0;
});

describe('ingestLegacyEvent', () => {
  it('produces the legacy payload to Kafka and reports ok', async () => {
    const outcome = await ingestLegacyEvent(makeRequest(), {
      buffers,
      produceIncomingEvent,
      deps: transportDeps,
    });

    expect(outcome.status).toBe('ok');
    expect(produced).toHaveLength(1);
    const { payload, partitionKey } = produced[0]!;

    expect(payload.projectId).toBe(PROJECT_ID);
    expect(payload.event.name).toBe('legacy_event');
    expect(payload.event.properties).toMatchObject({ foo: 'bar' });
    expect(payload.deviceId).toBeTruthy();
    expect(partitionKey).toBe(payload.deviceId);
  });

  it('forwards only the legacy fields, never a stray groups or secret', async () => {
    await ingestLegacyEvent(
      {
        ...makeRequest(),
        body: {
          ...legacyBody({ profileId: 'user-1' }),
          groups: { not: 'an array' },
          clientSecret: 'sec_from_body',
        } as unknown as DeprecatedPostEventPayload,
      },
      { buffers, produceIncomingEvent, deps: transportDeps }
    );

    const { event } = produced[0]!.payload;
    expect(event.groups).toEqual([]);
    expect(event.profileId).toBe('user-1');
    expect(JSON.stringify(event)).not.toContain('sec_from_body');
  });

  it('drops reserved property keys and keeps the event', async () => {
    await ingestLegacyEvent(
      {
        ...makeRequest(),
        body: legacyBody({
          properties: JSON.parse(
            '{"foo":"bar","constructor":"x","__proto__":{"x":"y"},"a.prototype.b":"x","nested":{"kept":"x","prototype":"x"}}'
          ),
        }),
      },
      { buffers, produceIncomingEvent, deps: transportDeps }
    );

    const { properties } = produced[0]!.payload.event;
    expect(properties).toMatchObject({ foo: 'bar', nested: { kept: 'x' } });
    expect(Object.keys(properties ?? {})).not.toContain('constructor');
    expect(Object.keys(properties ?? {})).not.toContain('__proto__');
    expect(Object.keys(properties ?? {})).not.toContain('a.prototype.b');
    expect(Object.keys(properties?.nested ?? {})).toEqual(['kept']);
  });

  it('mints the event id at the producer, like /track', async () => {
    await ingestLegacyEvent(makeRequest(), {
      buffers,
      produceIncomingEvent,
      deps: transportDeps,
    });

    expect(produced[0]?.payload.id).toMatch(UUID_PATTERN);
  });

  it('replaces the client-supplied timestamp with the server timestamp', async () => {
    await ingestLegacyEvent(makeRequest(), {
      buffers,
      produceIncomingEvent,
      deps: transportDeps,
    });

    const { payload } = produced[0]!;
    expect(payload.event.timestamp).toBe(requestTimestamp);
    expect(payload.event.isTimestampFromThePast).toBe(false);
  });

  it('writes nothing for a name with a lone surrogate, still reporting ok', async () => {
    const outcome = await ingestLegacyEvent(
      { ...makeRequest(), body: legacyBody({ name: JSON.parse('"\\ud800"') }) },
      { buffers, produceIncomingEvent, deps: transportDeps }
    );

    expect(outcome.status).toBe('ok');
    expect(produced).toHaveLength(0);
  });

  it('refuses when the client carries no project', async () => {
    const outcome = await ingestLegacyEvent(makeRequest(null), {
      buffers,
      produceIncomingEvent,
      deps: transportDeps,
    });

    expect(outcome.status).toBe('missing-project-id');
    expect(produced).toHaveLength(0);
  });
});

describe('recordLegacyEventRequest', () => {
  it('counts a request against its client id', async () => {
    const before = await counterValue(CLIENT_ID);

    recordLegacyEventRequest(CLIENT_ID);

    expect(await counterValue(CLIENT_ID)).toBe(before + 1);
  });

  it('keeps one series per client', async () => {
    const before = await counterValue(OTHER_CLIENT_ID);
    const otherBefore = await counterValue(CLIENT_ID);

    recordLegacyEventRequest(OTHER_CLIENT_ID);

    expect(await counterValue(OTHER_CLIENT_ID)).toBe(before + 1);
    expect(await counterValue(CLIENT_ID)).toBe(otherBefore);
  });

  it('is exposed under the name the removal decision will query', async () => {
    expect(await legacyEventRequestsTotal.get()).toMatchObject({
      name: 'openpanel_legacy_event_requests_total',
      type: 'counter',
    });
  });
});
