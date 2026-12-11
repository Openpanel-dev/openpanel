// The Kafka consumer's per-message handler: turns one topic payload into
// session lifecycle decisions and ClickHouse rows.
//
// Everything that touches Redis, Postgres, ClickHouse or a queue is injected
// (`IncomingEventDeps`) so tests drive the real code with recording doubles.
// `createIncomingEventDeps` binds it to one message's ctx, so the requestId the
// producer stamped reaches the row the consumer writes.

import { getTime, isSameDomain, parsePath } from '@openpanel/shared';
import {
  anyPass,
  isEmpty,
  isNil,
  mergeDeepRight,
  omit,
  pick,
  reject,
} from 'ramda';
import type {
  AddRevenueResult,
  RevenueCreditTarget,
  SessionIngestResult,
} from '../../../buffers/session-buffer';
import type { Ctx } from '../../../context';
import type { Logger } from '../../../logger';
import {
  getReferrerWithQuery,
  parseReferrer,
} from '../../../shared/parse-referrer';
import {
  type AiEventIdentitySource,
  buildAiEventRow,
  type IClickhouseAiEvent,
} from '../../ai/ai.service';
import {
  createEvent,
  type IServiceCreateEventPayload,
  type IServiceCreateEventPayloadWithId,
  type IServiceEvent,
} from '../../event/event.service';
import { matchEvent } from '../../notification/notification.service';
import type { IProjectFilters } from '../../project/project.constants';
import {
  getProjectAiStoreContentCached,
  getProjectByIdCached,
} from '../../project/project.service';
import type { IClickhouseSession } from '../../session/session.service';
import { sessionEndsEnqueued } from '../../session/src/session.metrics';
import type { EnqueueSessionEndInput } from '../../session/src/session-end';
import type { IncomingEventPayload } from './incoming-event';
import { sessionsStarted } from './ingest.metrics';

const GLOBAL_PROPERTIES = ['__path', '__referrer', '__timestamp', '__revenue'];

/** How far before the event `session_start` is stamped, so it sorts first. */
const SESSION_START_OFFSET_MS = 100;

const SESSION_UTM_KEYS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
] as const;

// UTM tags live on the landing URL only, so without this every later event in
// the session reports no campaign. The event's own tags win over the session's.
function inheritSessionUtm(
  properties: Record<string, unknown>,
  session: IClickhouseSession
): Record<string, unknown> {
  const ownQuery = properties.__query as Record<string, unknown> | undefined;
  const query = { ...ownQuery };
  for (const key of SESSION_UTM_KEYS) {
    if (!query[key] && session[key]) {
      query[key] = session[key];
    }
  }
  return { ...properties, __query: query };
}

// Strip empty/nullish from B, then deep-merge over A.
const merge = <A, B>(a: Partial<A>, b: Partial<B>): A & B =>
  mergeDeepRight(a, reject(anyPass([isEmpty, isNil]))(b)) as A & B;

/** Kafka delivery coordinates, when the event came through the consumer. */
export interface IncomingEventDelivery {
  partition: number;
  offset: string;
}

/** The project fields the filter and first-event checks read. */
export interface IncomingEventProject {
  firstEventAt?: Date | null;
  filters?: IProjectFilters[] | null;
  /** `false` keeps AI prompts and completions out of `ai_events`. */
}

/** The session-buffer subset this handler drives. */
export interface IncomingEventSessions {
  getExistingSession(options: {
    projectId: string;
    profileId: string;
  }): Promise<IClickhouseSession | null>;
  ingest(
    payload: IServiceCreateEventPayload
  ): Promise<SessionIngestResult | null>;
  addRevenue(options: {
    projectId: string;
    deviceId: string;
    sessionId: string;
    revenue: number;
    creditId?: string;
    attribution?: Record<string, unknown>;
  }): Promise<AddRevenueResult>;
  getRevenueCredit(
    projectId: string,
    creditId: string
  ): Promise<RevenueCreditTarget | null>;
}

export interface IncomingEventMetrics {
  sessionStarted(kind: 'new' | 'boundary'): void;
  sessionEndEnqueued(source: 'boundary'): void;
}

export interface IncomingEventDeps {
  /** Already scoped to the message's requestId; the handler only adds the
   *  Kafka delivery coordinates to it. */
  logger: Logger;
  sessions: IncomingEventSessions;
  createEvent(
    payload: IServiceCreateEventPayloadWithId
  ): Promise<{ document: unknown } | unknown>;
  checkNotificationRulesForEvent(
    payload: IServiceCreateEventPayload
  ): Promise<unknown>;
  projects: {
    getCached(projectId: string): Promise<IncomingEventProject | null>;
    /** Conditional update + cache clear; idempotent across workers. */
    markFirstEvent(projectId: string): Promise<unknown>;
    /** Read without an in-process cache, so an opt-out applies at once. */
    getAiStoreContent(projectId: string): Promise<boolean | null>;
  };
  enqueueSessionEnd(input: EnqueueSessionEndInput): Promise<unknown>;
  metrics: IncomingEventMetrics;
  aiEvents: {
    add(row: IClickhouseAiEvent): Promise<unknown>;
  };
}

/**
 * The one lookup a work scope cannot supply, resolved once at the composition
 * root (`apps/api`'s main.ts) rather than per message. `getProjectByIdCached`
 * is a module-scope `cacheablePerDb` keyed on the Postgres client, so the
 * message's own scope reaches the same process-lived cache ingest, http and
 * mcp read.
 */
export interface IncomingEventBindings {
  /**
   * BullMQ-producer orchestration (notification/src/notification-dispatch.ts).
   * Injected rather than imported so the hot path's per-message handler keeps
   * the notification module out of its own import graph. Takes the message's
   * own scope: an enqueue made here carries that message's requestId.
   */
  checkNotificationRulesForEvent(
    deps: Ctx,
    payload: IServiceCreateEventPayload
  ): Promise<unknown>;
}

/**
 * Binds `IncomingEventDeps` to one message's scope. Synchronous by design —
 * the hot path gets no per-message `await` it did not already have.
 */
export function createIncomingEventDeps(
  ctx: Ctx,
  bindings: IncomingEventBindings
): IncomingEventDeps {
  return {
    logger: ctx.logger,
    sessions: ctx.buffers.session,
    createEvent: (payload) => createEvent(ctx, payload),
    checkNotificationRulesForEvent: (payload) =>
      bindings.checkNotificationRulesForEvent(ctx, payload),
    projects: {
      getCached: (projectId) => getProjectByIdCached(ctx, projectId),
      getAiStoreContent: (projectId) =>
        getProjectAiStoreContentCached(ctx, projectId),
      markFirstEvent: async (projectId) => {
        await ctx.db.project.updateMany({
          where: { id: projectId, firstEventAt: null },
          data: { firstEventAt: new Date() },
        });
        await getProjectByIdCached.clear(ctx, projectId);
      },
    },
    enqueueSessionEnd: (input) => ctx.services.session.enqueueSessionEnd(input),
    metrics: {
      sessionStarted: (kind) => sessionsStarted.inc({ kind }),
      sessionEndEnqueued: (source) => sessionEndsEnqueued.inc({ source }),
    },
    aiEvents: {
      add: (row) => ctx.buffers.aiEvent.add(row),
    },
  };
}

async function isEventExcludedByProjectFilter(
  payload: IServiceCreateEventPayload,
  projectId: string,
  deps: IncomingEventDeps
): Promise<boolean> {
  const project = await deps.projects.getCached(projectId);
  const eventExcludeFilters = (project?.filters ?? []).filter(
    (f) => f.type === 'event'
  );
  if (eventExcludeFilters.length === 0) {
    return false;
  }
  return eventExcludeFilters.some((filter) => matchEvent(payload, filter));
}

/**
 * Records the project's first-ever event timestamp exactly once. The cached
 * project read makes this a no-op on every event after the first; the
 * conditional update keeps concurrent workers idempotent.
 */
async function markFirstEvent(
  projectId: string,
  logger: Logger,
  deps: IncomingEventDeps
) {
  const project = await deps.projects.getCached(projectId);
  if (!project || project.firstEventAt) {
    return;
  }
  await deps.projects.markFirstEvent(projectId);
  logger.info({ projectId }, 'Project received its first event');
}

async function createEventAndNotify(
  payload: IServiceCreateEventPayloadWithId,
  logger: Logger,
  projectId: string,
  deps: IncomingEventDeps
) {
  const isExcluded = await isEventExcludedByProjectFilter(
    payload,
    projectId,
    deps
  );
  if (isExcluded) {
    logger.info(
      { event: payload.name, projectId },
      'Event excluded by project filter'
    );
    return null;
  }

  logger.info({ event: payload }, 'Creating event');
  const [event] = await Promise.all([
    deps.createEvent(payload),
    deps.checkNotificationRulesForEvent(payload).catch(() => null),
  ]);
  // Only after the event is accepted — recording the first event before a
  // failed createEvent would leave the activation checklist claiming data
  // arrived that was never persisted.
  await markFirstEvent(projectId, logger, deps).catch(() => null);
  return event;
}

/** The fields a server-side event takes from the session it rides on, kept
 *  with a revenue credit so a redelivery is rebuilt the same way. */
const SESSION_ATTRIBUTION_FIELDS = [
  'deviceId',
  'sessionId',
  'properties',
  'referrer',
  'referrerName',
  'referrerType',
  'path',
  'origin',
  'os',
  'osVersion',
  'browserVersion',
  'browser',
  'device',
  'brand',
  'model',
  'city',
  'country',
  'region',
  'longitude',
  'latitude',
] as const;

const parseRevenue = (revenue: unknown): number | undefined => {
  if (!revenue) {
    return undefined;
  }
  if (typeof revenue === 'number') {
    return revenue;
  }
  if (typeof revenue === 'string') {
    const parsed = Number.parseFloat(revenue);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
};

export async function incomingEvent(
  jobPayload: IncomingEventPayload,
  deps: IncomingEventDeps,
  // Logged so a duplicate row in ClickHouse can be traced back to the exact
  // partition/offset that produced it.
  meta?: IncomingEventDelivery
) {
  // `requestId` rides in on `deps.logger`, which the consumer scopes to this
  // envelope's id; only the delivery coordinates are per-message news.
  const logger = meta
    ? deps.logger.child({
        kafkaPartition: meta.partition,
        kafkaOffset: meta.offset,
      })
    : deps.logger;
  const result = await ingestIncomingEvent(jobPayload, deps, logger);
  if (jobPayload.ai && isStoredEvent(result)) {
    await storeAiEvent(jobPayload, result.document, deps);
  }
  return result;
}

function isStoredEvent(
  result: unknown
): result is { document: AiEventIdentitySource } {
  return (
    typeof result === 'object' &&
    result !== null &&
    'document' in result &&
    typeof result.document === 'object' &&
    result.document !== null
  );
}

/**
 * The `ai_events` row follows the `events` row, never precedes it: it copies
 * the identity and session the event resolved to, and an event the project
 * filters excluded leaves no ai row behind.
 */
async function storeAiEvent(
  jobPayload: IncomingEventPayload,
  document: AiEventIdentitySource,
  deps: IncomingEventDeps
) {
  if (!jobPayload.ai) {
    return;
  }
  const storeContent =
    (await deps.projects.getAiStoreContent(jobPayload.projectId)) !== false;
  await deps.aiEvents.add(
    buildAiEventRow(jobPayload.ai, document, { storeContent })
  );
}

async function ingestIncomingEvent(
  jobPayload: IncomingEventPayload,
  deps: IncomingEventDeps,
  logger: Logger
) {
  const {
    geo,
    event: body,
    headers,
    projectId,
    deviceId,
    sessionId,
    uaInfo,
    ai,
    // Producer-minted; a redelivered message re-creates the same row id.
    // Absent on messages produced before the field existed — createEvent then
    // falls back to a fresh uuid.
    id: eventId,
  } = jobPayload;
  const properties: Record<string, unknown> = body.properties ?? {};
  const getProperty = (name: string): string | undefined => {
    // replace thing is just for older sdks when we didn't have `__`
    // remove when kiddokitchen app (24.09.02) is not used anymore
    return (
      ((properties[name] || properties[name.replace('__', '')]) as
        | string
        | null
        | undefined) ?? undefined
    );
  };

  const profileId = body.profileId ? String(body.profileId) : '';
  const createdAt = new Date(body.timestamp);
  const isTimestampFromThePast = body.isTimestampFromThePast;
  const url = getProperty('__path');
  const { path, hash, query, origin } = parsePath(url);
  const referrer = isSameDomain(getProperty('__referrer'), url)
    ? null
    : parseReferrer(getProperty('__referrer'));
  const utmReferrer = getReferrerWithQuery(query);
  // A client may send its own `__query` (for example first-touch utm tags it
  // persisted); the URL's query wins over it so a tagged landing is never lost.
  const clientQuery = properties.__query as Record<string, unknown> | undefined;
  // Typed as a plain record so `omit`'s key set is `string`, not the two
  // literal keys the spread would otherwise infer.
  const eventProperties: Record<string, unknown> = {
    ...properties,
    __hash: hash,
    __query: clientQuery || query ? { ...clientQuery, ...query } : undefined,
  };
  const sdkName = headers['openpanel-sdk-name'];
  const sdkVersion = headers['openpanel-sdk-version'];

  const baseEvent: IServiceCreateEventPayload = {
    name: body.name,
    profileId,
    projectId,
    deviceId,
    sessionId,
    properties: omit(GLOBAL_PROPERTIES, eventProperties),
    groups: body.groups ?? [],
    createdAt,
    duration: 0,
    sdkName,
    sdkVersion,
    city: geo.city,
    country: geo.country,
    region: geo.region,
    longitude: geo.longitude,
    latitude: geo.latitude,
    path,
    origin,
    referrer: referrer?.url || '',
    referrerName: utmReferrer?.name || referrer?.name || referrer?.url,
    referrerType: utmReferrer?.type || referrer?.type || '',
    os: uaInfo.os,
    osVersion: uaInfo.osVersion,
    browser: uaInfo.browser,
    browserVersion: uaInfo.browserVersion,
    device: uaInfo.device,
    brand: uaInfo.brand,
    model: uaInfo.model,
    revenue:
      body.name === 'revenue' && '__revenue' in properties
        ? parseRevenue(properties.__revenue)
        : undefined,
  };

  // Server-side, AI and "timestamp from the past" events ride alongside an
  // existing client session if there is one — they don't open / close
  // sessions of their own. AI counts as server-side even when the caller
  // forwards a browser's user-agent.
  if (uaInfo.isServer || isTimestampFromThePast || ai) {
    // A redelivered revenue event that was already credited is rebuilt from
    // what was stored with the credit: its session, its enrichment and so its
    // filter decision. Otherwise a profile that moved on (another session,
    // another country) could re-attribute or drop the row while the amount
    // stays on the first session.
    const prior =
      baseEvent.name === 'revenue' && baseEvent.revenue && eventId
        ? await deps.sessions.getRevenueCredit(projectId, eventId)
        : null;
    if (prior) {
      return createEventAndNotify(
        {
          ...(baseEvent as IServiceEvent),
          ...(prior.attribution as Partial<IServiceEvent> | undefined),
          sessionId: prior.sessionId,
          deviceId: prior.deviceId,
          id: eventId,
        },
        logger,
        projectId,
        deps
      );
    }

    const session =
      profileId && !isTimestampFromThePast
        ? await deps.sessions.getExistingSession({ profileId, projectId })
        : null;

    const payload = {
      ...baseEvent,
      // Falls back to the ids the producer already resolved, not ''. /track
      // returns these two in its response, so storing '' made the response
      // describe a row that does not exist.
      deviceId: session?.device_id || deviceId,
      sessionId: session?.id || sessionId,
      properties: session
        ? inheritSessionUtm(baseEvent.properties, session)
        : baseEvent.properties,
      referrer: session?.referrer ?? undefined,
      referrerName: session?.referrer_name ?? undefined,
      referrerType: session?.referrer_type ?? undefined,
      path: session?.exit_path ?? baseEvent.path,
      origin: session?.exit_origin ?? baseEvent.origin,
      os: session?.os ?? baseEvent.os,
      osVersion: session?.os_version ?? baseEvent.osVersion,
      browserVersion: session?.browser_version ?? baseEvent.browserVersion,
      browser: session?.browser ?? baseEvent.browser,
      device: session?.device ?? baseEvent.device,
      brand: session?.brand ?? baseEvent.brand,
      model: session?.model ?? baseEvent.model,
      city: session?.city ?? baseEvent.city,
      country: session?.country ?? baseEvent.country,
      region: session?.region ?? baseEvent.region,
      longitude: session?.longitude ?? baseEvent.longitude,
      latitude: session?.latitude ?? baseEvent.latitude,
    };

    // The event row carries the session's id, so the session's revenue must
    // carry the event's amount — otherwise per-session reports (entry pages,
    // referrers) miss every payment tracked from a backend.
    // Checked against the enriched payload, as createEventAndNotify does, so
    // an excluded event leaves the session untouched. A failed credit throws
    // and the message is redelivered; `creditId` keeps that to one credit.
    if (
      session &&
      baseEvent.name === 'revenue' &&
      baseEvent.revenue &&
      !(await isEventExcludedByProjectFilter(payload, projectId, deps))
    ) {
      const credit = await deps.sessions.addRevenue({
        projectId,
        deviceId: session.device_id,
        sessionId: session.id,
        revenue: baseEvent.revenue,
        creditId: eventId,
        attribution: pick(SESSION_ATTRIBUTION_FIELDS, payload),
      });
      // Another delivery of this event got there first: use its attribution.
      if (credit.status === 'duplicate') {
        Object.assign(payload, credit.attribution, {
          sessionId: credit.sessionId,
          deviceId: credit.deviceId,
        });
      }
    }

    return createEventAndNotify(
      { ...(payload as IServiceEvent), id: eventId },
      logger,
      projectId,
      deps
    );
  }

  if (await isEventExcludedByProjectFilter(baseEvent, projectId, deps)) {
    logger.info(
      { event: baseEvent.name, projectId },
      'Skipping session_start and event (excluded by project filter)'
    );
    return null;
  }

  // The single source of truth for session lifecycle. Reads the current
  // session, decides extend/new/boundary, writes back. The returned
  // `current` is the canonical session — use its referrer fields for
  // inheritance.
  const session = await deps.sessions.ingest(baseEvent);

  if (session?.kind === 'boundary') {
    // Close the old session in a separate job (one Redis-buffered insert
    // for the session_end event + notification rule check). Idempotent via
    // BullMQ jobId dedup.
    await deps
      .enqueueSessionEnd({
        payload: baseEvent,
        closedSession: session.closed,
      })
      .then(() => deps.metrics.sessionEndEnqueued('boundary'))
      .catch((error) => {
        logger.error(
          { err: error, deviceId, sessionId: session.closed.id },
          'Error enqueueing session_end on boundary'
        );
      });
  }

  if (session?.kind === 'new' || session?.kind === 'boundary') {
    deps.metrics.sessionStarted(session.kind);
    // No `id` here: session_start is a second, derived row and must not share
    // the producer-minted id of the event that triggered it.
    await createEventAndNotify(
      {
        ...baseEvent,
        name: 'session_start',
        createdAt: new Date(
          getTime(baseEvent.createdAt) - SESSION_START_OFFSET_MS
        ),
      },
      logger,
      projectId,
      deps
    ).catch((error) => {
      logger.error(
        { err: error, event: baseEvent },
        'Error creating session start event'
      );
      throw error;
    });
  }

  // Inherit referrer and UTM from the canonical session for the actual event.
  // For 'extend' this preserves the original session's attribution across
  // mid-session events; for 'new' / 'boundary' it's the event's own
  // (which `ingest` just stored on the fresh session).
  const finalPayload: IServiceCreateEventPayload = session
    ? {
        ...merge(baseEvent, {
          referrer: session.current.referrer,
          referrerName: session.current.referrer_name,
          referrerType: session.current.referrer_type,
        } as Partial<IServiceCreateEventPayload>),
        properties: inheritSessionUtm(baseEvent.properties, session.current),
      }
    : baseEvent;

  return createEventAndNotify(
    { ...finalPayload, id: eventId },
    logger,
    projectId,
    deps
  );
}
