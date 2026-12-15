// Deletes people on request: everything stored up to the moment of the request
// goes, what arrives from someone who comes back later stays.
//
// Each request gets two passes. The first hides the data within minutes. The
// second, a day later, catches what was still in Kafka, in a buffer or in a
// session that closed late. The row is the state machine: a pass that dies is
// run again from the start, and looks before it deletes.

import type { ProfileDeletion } from '@openpanel/db/src/prisma-client';
import { generateSecureId } from '@openpanel/shared';
import {
  extendLockScript,
  releaseLockScript,
} from '../../buffers/redis-script';
import { resolveSessionTimeoutMs } from '../../buffers/session-buffer';
import { chQuery } from '../../ch-query';
import type { ServiceDeps, Services } from '../../services';
import { TABLE_NAMES } from '../../shared/ch-tables';
import { PROJECT_TABLES } from '../../shared/project-tables';
import { convertClickhouseDateToJs } from '../session/src/dates';
import { suppressSessionEnd } from '../session/src/session-end';
import {
  type CutoffById,
  candidateSessionsQuery,
  cohortSampleRows,
  type DeletionBatch,
  type DeletionPass,
  profileRows,
  propertyValueRows,
  returnedProfilesQuery,
  sessionOwnersQuery,
  sessionRows,
  uniquePropertyValuesQuery,
} from './src/deletion-sql';
import {
  deleteRows,
  findStorageTables,
  type StorageTable,
} from './src/deletion-storage';

const SECOND_PASS_DELAY_MS = 24 * 60 * 60 * 1000;

const LOCK_KEY = 'lock:profile-deletion';
const LOCK_TTL_SECONDS = 60;
const LOCK_RENEW_MS = 20_000;

// A batch costs about what one person costs: every delete visits all parts.
const MAX_BATCH_SIZE = 100;
// ClickHouse caps one URL parameter at 128 KB as sent, and a list is one.
const MAX_LIST_BYTES = 100_000;

const STACK_FRAME = /^\s+at .+:\d+:\d+\)?$/gm;

// Rows pile up in Redis while a flush is paused, so a slow delete gives up; it
// runs on in ClickHouse and the next run finds it done.
const PAUSED_DELETE_TIMEOUT_MS = 2 * 60 * 1000;

/** Longer than an ingest takes between reading a live session and writing it. */
const LIVE_SESSION_SETTLE_MS = 1000;
const LIVE_SESSION_MAX_ROUNDS = 5;

type DeletionRequest = Pick<
  ProfileDeletion,
  'id' | 'projectId' | 'requestedAt' | 'sessionIds'
> & { profileId: string };

export interface ProfileDeletionView {
  id: string;
  status: ProfileDeletion['status'];
  requestedAt: Date;
  hiddenAt: Date | null;
  completedAt: Date | null;
}

const VIEW_FIELDS = {
  id: true,
  status: true,
  requestedAt: true,
  hiddenAt: true,
  completedAt: true,
} as const;

interface Sessions {
  /** Session id to the person it belongs to. */
  owners: Map<string, string>;
  /** Devices whose live session may be one of the person's. */
  devices: Set<string>;
}

export function createProfileDeletionService(
  deps: ServiceDeps,
  _services: () => Services
) {
  /** Asking again while a request waits for its first pass returns that one. */
  async function request(
    projectId: string,
    profileId: string
  ): Promise<ProfileDeletionView> {
    const pending = await deps.db.profileDeletion.findFirst({
      where: { projectId, profileId, status: 'pending' },
      select: VIEW_FIELDS,
    });
    if (pending) {
      return pending;
    }
    return deps.db.profileDeletion.create({
      data: { projectId, profileId, requestedAt: new Date() },
      select: VIEW_FIELDS,
    });
  }

  async function get(
    projectId: string,
    id: string
  ): Promise<ProfileDeletionView | null> {
    return deps.db.profileDeletion.findFirst({
      where: { id, projectId },
      select: VIEW_FIELDS,
    });
  }

  /** One worker, one project at a time: every delete visits a whole table. */
  async function runDue(): Promise<void> {
    const lockId = generateSecureId('lock');
    const acquired = await deps.redis.set(
      LOCK_KEY,
      lockId,
      'EX',
      LOCK_TTL_SECONDS,
      'NX'
    );
    if (acquired !== 'OK') {
      return;
    }
    const renewal = setInterval(() => {
      extendLockScript(
        deps.redis,
        [LOCK_KEY],
        [lockId, String(LOCK_TTL_SECONDS)]
      ).catch((error) =>
        deps.logger.warn({ err: error }, 'Profile deletion lock not renewed')
      );
    }, LOCK_RENEW_MS);
    try {
      await runPass('first');
      await runPass('second');
    } finally {
      clearInterval(renewal);
      await releaseLockScript(deps.redis, [LOCK_KEY], [lockId]);
    }
  }

  async function runPass(pass: DeletionPass): Promise<void> {
    const due =
      pass === 'first'
        ? { status: 'pending' as const }
        : {
            status: 'hidden' as const,
            requestedAt: { lte: new Date(Date.now() - SECOND_PASS_DELAY_MS) },
          };
    const projects = await deps.db.profileDeletion.findMany({
      where: due,
      distinct: ['projectId'],
      select: { projectId: true },
    });
    for (const { projectId } of projects) {
      const rows = await deps.db.profileDeletion.findMany({
        where: { ...due, projectId },
        orderBy: { requestedAt: 'asc' },
        take: MAX_BATCH_SIZE,
      });
      const requests = limitToOneList(
        rows.filter((row): row is typeof row & { profileId: string } =>
          Boolean(row.profileId)
        )
      );
      try {
        await deletePeople(projectId, pass, requests);
        deps.logger.info(
          { projectId, pass, count: requests.length },
          'Profile deletion pass complete'
        );
      } catch (error) {
        // The requests stay due, so the next run picks them up.
        deps.logger.error(
          { ...describeError(error), projectId, pass, count: requests.length },
          'Profile deletion pass failed'
        );
      }
    }
  }

  async function deletePeople(
    projectId: string,
    pass: DeletionPass,
    requests: DeletionRequest[]
  ): Promise<void> {
    const profiles = latestCutoffs(requests);

    // What is queued now is then found and deleted like everything else.
    await flushBuffers();

    const sessions = await findSessions(projectId, profiles, requests);
    const tables = await findStorageTables(
      deps,
      PROJECT_TABLES.map((table) => table.name)
    );
    const batch: DeletionBatch = {
      projectId,
      pass,
      profiles,
      notReturned: await findNotReturned(projectId, profiles),
    };

    const cutoffs = await deleteSessions(batch, sessions, requests, tables);
    await deleteProfiles(batch, tables);
    // Before the view it is looked up in, or a crash would lose the values.
    await deletePropertyValues(batch, cutoffs, tables);
    for (const { name } of PROJECT_TABLES) {
      if (name !== TABLE_NAMES.sessions && name !== TABLE_NAMES.profiles) {
        await deleteFromTable(name, batch, cutoffs, tables);
      }
    }
    const cohortMetadata = tables.get(TABLE_NAMES.cohort_metadata);
    if (cohortMetadata) {
      await deleteRows(deps, cohortMetadata, cohortSampleRows(batch));
    }
    await deleteNotifications(projectId, profiles, cutoffs);

    await finish(pass, requests);
  }

  async function flushBuffers(): Promise<void> {
    const { event, session, aiEvent, replay, profileBackfill } = deps.buffers;
    for (const buffer of [session, event, aiEvent, replay, profileBackfill]) {
      await buffer.tryFlush();
    }
  }

  /**
   * The sessions that are the person's own. A shared device can log a second
   * person in during one session; it then belongs to whoever came last.
   */
  async function findSessions(
    projectId: string,
    profiles: CutoffById,
    requests: DeletionRequest[]
  ): Promise<Sessions> {
    const owners = new Map<string, string>();
    for (const { profileId, sessionIds } of requests) {
      for (const id of sessionIds) {
        owners.set(id, profileId);
      }
    }

    const candidates = await chQuery<{
      session_id: string;
      profile_id: string;
    }>(deps, candidateSessionsQuery(projectId, profiles));
    const personBySession = new Map(
      candidates.map((row) => [row.session_id, row.profile_id])
    );
    const devices = new Set(profiles.keys());
    const knownSessions = new Set<string>();
    for (const ids of chunkIds([...personBySession.keys()])) {
      const rows = await chQuery<{
        id: string;
        owner: string;
        device: string;
      }>(deps, sessionOwnersQuery(projectId, ids));
      for (const { id, owner, device } of rows) {
        knownSessions.add(id);
        devices.add(device);
        const isAnonymous = owner === device;
        const person = profiles.has(owner) ? owner : personBySession.get(id);
        if (person && (profiles.has(owner) || isAnonymous)) {
          owners.set(id, person);
        }
      }
    }
    for (const [id, person] of personBySession) {
      if (!knownSessions.has(id)) {
        owners.set(id, person);
      }
    }
    return { owners, devices };
  }

  async function findNotReturned(
    projectId: string,
    profiles: CutoffById
  ): Promise<string[]> {
    const rows = await chQuery<{ profile_id: string }>(
      deps,
      returnedProfilesQuery(projectId, profiles)
    );
    const returned = new Set(rows.map((row) => row.profile_id));
    return [...profiles.keys()].filter((id) => !returned.has(id));
  }

  /**
   * A live session is extended by writing a row that cancels the previous one.
   * Once that previous row is deleted the cancelling row corrupts the counts,
   * so the live session goes first and flushing waits until both are gone.
   */
  async function deleteSessions(
    batch: DeletionBatch,
    sessions: Sessions,
    requests: DeletionRequest[],
    tables: Map<string, StorageTable>
  ): Promise<CutoffById> {
    return deps.buffers.session.whileFlushPaused(async () => {
      await endLiveSessions(batch, sessions);
      await saveSessionIds(sessions, requests);
      const cutoffs = sessionCutoffs(sessions, batch.profiles);
      await deps.buffers.session.removeQueuedSessions(batch.projectId, cutoffs);
      await deleteFromTable(
        TABLE_NAMES.sessions,
        batch,
        cutoffs,
        tables,
        PAUSED_DELETE_TIMEOUT_MS
      );
      return cutoffs;
    });
  }

  /**
   * Ingest reads a live session and writes it back in two steps, so an event in
   * between can bring one back. Looks again until none does.
   */
  async function endLiveSessions(
    { projectId, profiles }: DeletionBatch,
    sessions: Sessions
  ): Promise<void> {
    for (let round = 0; round < LIVE_SESSION_MAX_ROUNDS; round++) {
      const live = await findLiveSessions(projectId, profiles, sessions);
      for (const session of live) {
        sessions.owners.set(session.id, session.profile_id);
        await suppressSessionEnd(
          deps.redis,
          session,
          resolveSessionTimeoutMs(deps.config)
        );
        await deps.buffers.session.cleanup({
          projectId,
          deviceId: session.device_id,
          sessionId: session.id,
          profileId: session.profile_id,
        });
      }
      if (live.length === 0 && round > 0) {
        return;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_SESSION_SETTLE_MS)
      );
    }
  }

  async function findLiveSessions(
    projectId: string,
    profiles: CutoffById,
    { devices }: Sessions
  ) {
    const buffer = deps.buffers.session;
    const found = await Promise.all([
      ...[...profiles.keys()].map(async (profileId) => [
        await buffer.getExistingSession({ projectId, profileId }),
      ]),
      ...chunkIds([...devices]).map((deviceIds) =>
        buffer.getExistingSessions(projectId, deviceIds)
      ),
    ]);
    const live = new Map(
      found.flat().flatMap((session) => {
        const cutoff = session && profiles.get(session.profile_id);
        const isDeleted =
          cutoff && convertClickhouseDateToJs(session.created_at) <= cutoff;
        return isDeleted ? [[session.id, session] as const] : [];
      })
    );
    return [...live.values()];
  }

  /** Before the first delete: the rows that lead to the sessions go with it. */
  async function saveSessionIds(
    { owners }: Sessions,
    requests: DeletionRequest[]
  ): Promise<void> {
    const sessionsByPerson = new Map<string, string[]>();
    for (const [sessionId, person] of owners) {
      const ids = sessionsByPerson.get(person) ?? [];
      ids.push(sessionId);
      sessionsByPerson.set(person, ids);
    }
    for (const { id, profileId } of requests) {
      await deps.db.profileDeletion.update({
        where: { id },
        data: { sessionIds: sessionsByPerson.get(profileId) ?? [] },
      });
    }
  }

  /** A flush merges a profile with its stored version, so none may run now. */
  async function deleteProfiles(
    batch: DeletionBatch,
    tables: Map<string, StorageTable>
  ): Promise<void> {
    await deps.buffers.profile.whileFlushPaused(async () => {
      await deps.buffers.profile.forget(batch.projectId, batch.profiles);
      await deleteFromTable(
        TABLE_NAMES.profiles,
        batch,
        new Map(),
        tables,
        PAUSED_DELETE_TIMEOUT_MS
      );
    });
  }

  async function deletePropertyValues(
    { projectId, profiles }: DeletionBatch,
    cutoffs: CutoffById,
    tables: Map<string, StorageTable>
  ): Promise<void> {
    const table = tables.get(TABLE_NAMES.event_property_values_mv);
    if (!table) {
      return;
    }
    const hashes = new Set<string>();
    for (const sessions of chunkSessions(cutoffs)) {
      const rows = await chQuery<{ hash: string }>(
        deps,
        uniquePropertyValuesQuery(projectId, profiles, sessions)
      );
      for (const row of rows) {
        hashes.add(row.hash);
      }
    }
    for (const part of chunkIds([...hashes])) {
      await deleteRows(deps, table, propertyValueRows(projectId, part));
    }
  }

  async function deleteFromTable(
    name: string,
    batch: DeletionBatch,
    cutoffs: CutoffById,
    tables: Map<string, StorageTable>,
    timeoutMs?: number
  ): Promise<void> {
    const storage = tables.get(name);
    const table = PROJECT_TABLES.find((candidate) => candidate.name === name);
    if (!(storage && table)) {
      return;
    }
    const byProfile = profileRows(table, batch);
    if (byProfile) {
      await deleteRows(deps, storage, byProfile, timeoutMs);
    }
    for (const sessions of chunkSessions(cutoffs)) {
      const bySession = sessionRows(table, batch.projectId, sessions);
      if (bySession) {
        await deleteRows(deps, storage, bySession, timeoutMs);
      }
    }
  }

  /** The payload is the event, or the events of a funnel, that set it off. */
  async function deleteNotifications(
    projectId: string,
    profiles: CutoffById,
    sessions: CutoffById
  ): Promise<void> {
    const toParams = (cutoffs: CutoffById) =>
      [
        [...cutoffs.keys()],
        [...cutoffs.values()].map((cutoff) => cutoff.toISOString()),
      ] as const;
    const [profileIds, profileCutoffs] = toParams(profiles);
    const [sessionIds, sessionCutoffs] = toParams(sessions);
    await deps.db.$executeRaw`
      DELETE FROM notifications
      WHERE "projectId" = ${projectId} AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(payload->'funnel') = 'array'
            THEN payload->'funnel'
            ELSE jsonb_build_array(payload->'event')
          END
        ) AS event
        WHERE EXISTS (
          SELECT 1 FROM unnest(${profileIds}::text[], ${profileCutoffs}::text[]) AS person(id, cutoff)
          WHERE event->>'profileId' = person.id AND event->>'createdAt' <= person.cutoff
        ) OR EXISTS (
          SELECT 1 FROM unnest(${sessionIds}::text[], ${sessionCutoffs}::text[]) AS session(id, cutoff)
          WHERE event->>'sessionId' = session.id AND event->>'createdAt' <= session.cutoff
            AND coalesce(event->>'profileId', '') IN ('', event->>'deviceId')
        )
      )
    `;
  }

  async function finish(
    pass: DeletionPass,
    requests: DeletionRequest[]
  ): Promise<void> {
    await deps.db.profileDeletion.updateMany({
      where: { id: { in: requests.map((row) => row.id) } },
      data:
        pass === 'first'
          ? { status: 'hidden', hiddenAt: new Date() }
          : {
              status: 'done',
              completedAt: new Date(),
              profileId: null,
              sessionIds: [],
            },
    });
  }

  return { request, get, runDue };
}

function sessionCutoffs(
  { owners }: Sessions,
  profiles: CutoffById
): Map<string, Date> {
  return new Map(
    [...owners].flatMap(([sessionId, person]) => {
      const cutoff = profiles.get(person);
      return cutoff ? [[sessionId, cutoff] as const] : [];
    })
  );
}

/** Without the message: a driver can put the ids of a query in it. */
function describeError(error: unknown) {
  if (!(error instanceof Error)) {
    return { errorType: typeof error };
  }
  return {
    errorType: error.name,
    errorCode: 'code' in error ? String(error.code) : undefined,
    errorFrames: error.stack?.match(STACK_FRAME)?.map((frame) => frame.trim()),
  };
}

function latestCutoffs(requests: DeletionRequest[]): Map<string, Date> {
  const cutoffs = new Map<string, Date>();
  for (const { profileId, requestedAt } of requests) {
    const known = cutoffs.get(profileId);
    if (!known || known < requestedAt) {
      cutoffs.set(profileId, requestedAt);
    }
  }
  return cutoffs;
}

/** As many of the oldest requests as fit in one list; the rest wait a run. */
function limitToOneList(requests: DeletionRequest[]): DeletionRequest[] {
  const [firstIds = []] = chunkIds(requests.map((row) => row.profileId));
  return requests.slice(0, firstIds.length);
}

/** Splits ids into lists that each fit in one parameter. */
function chunkIds(ids: string[]): string[][] {
  const chunks: string[][] = [];
  let bytes = 0;
  for (const id of ids) {
    const size = encodeURIComponent(`'${id}',`).length;
    const current = chunks.at(-1);
    if (current && bytes + size <= MAX_LIST_BYTES) {
      current.push(id);
      bytes += size;
    } else {
      chunks.push([id]);
      bytes = size;
    }
  }
  return chunks;
}

/** At least one chunk, so a person without sessions is still looked up. */
function chunkSessions(cutoffs: CutoffById): Map<string, Date>[] {
  const entries = [...cutoffs];
  let start = 0;
  const chunks = chunkIds([...cutoffs.keys()]).map(({ length }) => {
    const part = new Map(entries.slice(start, start + length));
    start += length;
    return part;
  });
  return chunks.length > 0 ? chunks : [new Map()];
}
