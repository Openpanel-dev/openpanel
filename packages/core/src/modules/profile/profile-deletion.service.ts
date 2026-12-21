// Deletes people on request: everything stored up to the moment of the request
// goes, what arrives from someone who comes back later stays.
//
// Each request gets two passes. The first hides the data on the next run. The
// second, a day later, catches what was still in Kafka, in a buffer or in a
// session that closed late. The row is the state machine: a pass that dies is
// run again from the start, and looks before it deletes.

import type { ProfileDeletion } from '@openpanel/db/src/prisma-client';
import { generateSecureId, getSafeJson } from '@openpanel/shared';
import {
  extendLockScript,
  releaseLockScript,
} from '../../buffers/redis-script';
import { resolveSessionTimeoutMs } from '../../buffers/session-buffer';
import type { ServiceDeps, Services } from '../../services';
import { TABLE_NAMES } from '../../shared/ch-tables';
import { PROJECT_TABLES } from '../../shared/project-tables';
import { convertClickhouseDateToJs } from '../session/src/dates';
import { suppressSessionEnd } from '../session/src/session-end';
import { removeMarkedRows } from './src/deletion-purge';
import {
  type CutoffById,
  candidateSessionsQuery,
  type DeletionBatch,
  type DeletionPass,
  profileListRows,
  profileRows,
  propertyValueRows,
  returnedProfilesQuery,
  sessionOwnersQuery,
  sessionRows,
  uniquePropertyValuesQuery,
} from './src/deletion-sql';
import {
  type Deadline,
  deadlineIn,
  deleteRows,
  findStorageTables,
  readRows,
  type StorageTable,
} from './src/deletion-storage';

/** Which fields of a buffer's row name a person and which a session. */
interface DeadLetterIdentity {
  profile: string[];
  session: string[];
}

/** The string values of `fields` in a queued row; none when it does not parse. */
function fieldValues(row: string, fields: string[]): string[] {
  const parsed = getSafeJson<Record<string, unknown>>(row);
  return fields
    .map((field) => parsed?.[field])
    .filter((value): value is string => typeof value === 'string');
}

/**
 * A row that does not parse cannot be attributed by field, so any id it holds
 * as a JSON string counts.
 */
function namesDeleted(
  row: string,
  projectId: string,
  identity: DeadLetterIdentity,
  profiles: CutoffById,
  sessionIds: ReadonlySet<string>
): boolean {
  const parsed = getSafeJson<Record<string, unknown>>(row);
  if (!parsed) {
    return [...profiles.keys(), ...sessionIds].some((id) =>
      row.includes(JSON.stringify(id))
    );
  }
  if (parsed.project_id !== projectId) {
    return false;
  }
  const namesProfile = fieldValues(row, identity.profile).some((id) =>
    profiles.has(id)
  );
  const namesSession = fieldValues(row, identity.session).some((id) =>
    sessionIds.has(id)
  );
  return namesProfile || namesSession;
}

/** From the first pass, which can itself come days after the request. */
const SECOND_PASS_DELAY_MS = 24 * 60 * 60 * 1000;

const LOCK_KEY = 'lock:profile-deletion';
const LOCK_TTL_SECONDS = 60;
const LOCK_RENEW_MS = 20_000;

// A batch costs about what one person costs: every delete visits all parts.
const MAX_BATCH_SIZE = 100;
// ClickHouse caps one URL parameter at 128 KB as sent, and a list is one.
const MAX_LIST_BYTES = 100_000;
/** What the ClickHouse client puts a backslash before. */
const ESCAPED_IN_PARAMETER = /[\\'\t\n\r]/g;

/**
 * A failed batch waits for a later run and comes back half the size, so one
 * request that cannot be done ends up alone. Just under the 6 hours between
 * runs, or a retry would miss the run it is meant for.
 */
const RETRY_BASE_DELAY_MS = 5 * 60 * 60 * 1000;
const RETRY_MAX_DELAY_MS = 23 * 60 * 60 * 1000;
/** Then the cause is ClickHouse or Redis, and more tries add to its load. */
const MAX_FAILED_PROJECTS_PER_RUN = 3;

const STACK_FRAME = /^\s+at .+:\d+:\d+\)?$/gm;

// Rows of every project pile up in Redis while a flush is paused, so all that
// happens in one pause shares this. A delete that takes longer runs on in
// ClickHouse, and the next attempt finds it done.
const MAX_PAUSE_MS = 2 * 60 * 1000;

/**
 * Past this the purge stops waiting; its rewrites run on in ClickHouse and the
 * next run picks up what is still marked.
 */
const MAX_PURGE_MS = 12 * 60 * 60 * 1000;
/** A deletion run can hold the lock for a while; the purge has a month to wait. */
const MAX_PURGE_LOCK_WAIT_MS = 4 * 60 * 60 * 1000;
const PURGE_LOCK_POLL_MS = 10_000;

/** Longer than an ingest takes between reading a live session and writing it. */
const LIVE_SESSION_SETTLE_MS = 1000;
const LIVE_SESSION_MAX_ROUNDS = 5;

/**
 * An async insert returns before its rows can be queried, and on a cluster any
 * insert returns before its shard and the other replicas have them. The second
 * pass takes what needs longer than this.
 */
const INSERT_SETTLE_MS = 5000;

type DeletionRequest = Pick<
  ProfileDeletion,
  'id' | 'projectId' | 'requestedAt' | 'sessionIds' | 'attempts'
> & { profileId: string };

export interface ProfileDeletionView {
  id: string;
  status: ProfileDeletion['status'];
  requestedAt: Date;
  hiddenAt: Date | null;
  completedAt: Date | null;
}

/** One run of the job. */
interface Run {
  /** What is asked for later waits for the next run, or a run never ends. */
  startedAt: Date;
  /** Left alone for the rest of the run. */
  failedProjects: Set<string>;
}

/** A pass only moves a request on from here, so a stale run cannot undo one. */
const STATUS_BEFORE = { first: 'pending', second: 'hidden' } as const;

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
  let isLeaseLost = false;
  /** Renewal can fail without an answer, so the lease also runs out on time. */
  let leaseExpiresAt = 0;

  /** Another worker may have taken over, so this one must not delete on. */
  function assertLease(): void {
    if (isLeaseLost || performance.now() >= leaseExpiresAt) {
      throw new Error('Profile deletion lock was lost');
    }
  }

  /**
   * Asking again while a request waits for its first pass moves that request's
   * cut-off to now, so what came in since is deleted too.
   */
  async function request(
    projectId: string,
    profileId: string
  ): Promise<ProfileDeletionView> {
    const requestedAt = new Date();
    const waiting = { projectId, profileId, status: 'pending' as const };
    return deps.db.$transaction(async (tx) => {
      // Requests for one person take turns, or each could create its own row.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([LOCK_KEY, projectId, profileId])}, 0))`;
      // Never back: the turns can come in another order than the requests.
      await tx.profileDeletion.updateMany({
        where: { ...waiting, requestedAt: { lt: requestedAt } },
        data: { requestedAt },
      });
      const pending = await tx.profileDeletion.findFirst({
        where: waiting,
        select: VIEW_FIELDS,
      });
      return (
        pending ??
        (await tx.profileDeletion.create({
          data: { projectId, profileId, requestedAt },
          select: VIEW_FIELDS,
        }))
      );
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

  /**
   * A done request no longer knows the person, so only an open one is found.
   * A pending one wins: its cut-off is taken before the lock, so it can be
   * older than a hidden one that overtook it.
   */
  async function findOpen(
    projectId: string,
    profileId: string
  ): Promise<ProfileDeletionView | null> {
    const open = await deps.db.profileDeletion.findMany({
      where: { projectId, profileId, status: { in: ['pending', 'hidden'] } },
      orderBy: { requestedAt: 'desc' },
      select: VIEW_FIELDS,
    });
    return open.find(({ status }) => status === 'pending') ?? open[0] ?? null;
  }

  /** One worker, one project at a time: every delete visits a whole table. */
  async function runDue(): Promise<void> {
    await whileLeased(async () => {
      const run = { startedAt: new Date(), failedProjects: new Set<string>() };
      await runPass('first', run);
      await runPass('second', run);
    });
  }

  /**
   * Removes rows that light deletes only hid from disk. Shares the lock with
   * the passes, whose deletes would otherwise wait behind its rewrites.
   */
  async function purgeDeletedRows(): Promise<void> {
    const waitUntil = performance.now() + MAX_PURGE_LOCK_WAIT_MS;
    while (!(await whileLeased(removeAllMarkedRows))) {
      if (performance.now() >= waitUntil) {
        throw new Error('Profile deletion lock stayed taken');
      }
      await new Promise((resolve) => setTimeout(resolve, PURGE_LOCK_POLL_MS));
    }
  }

  async function removeAllMarkedRows(): Promise<void> {
    const tables = await findStorageTables(
      deps,
      PROJECT_TABLES.map((table) => table.name)
    );
    await removeMarkedRows(deps, tables.values(), {
      deadline: deadlineIn(MAX_PURGE_MS),
      beforeApply: assertLease,
    });
  }

  /** Runs `work` unless another worker holds the lock; false when it did not. */
  async function whileLeased(work: () => Promise<void>): Promise<boolean> {
    const lockId = generateSecureId('lock');
    // The lock may have been granted at any moment of the round trip.
    const requestedAt = performance.now();
    const acquired = await deps.redis.set(
      LOCK_KEY,
      lockId,
      'EX',
      LOCK_TTL_SECONDS,
      'NX'
    );
    if (acquired !== 'OK') {
      return false;
    }
    isLeaseLost = false;
    leaseExpiresAt = requestedAt + LOCK_TTL_SECONDS * 1000;
    const renewal = setInterval(async () => {
      const renewedAt = performance.now();
      try {
        const extended = await extendLockScript(
          deps.redis,
          [LOCK_KEY],
          [lockId, String(LOCK_TTL_SECONDS)]
        );
        isLeaseLost ||= extended !== 1;
        if (!isLeaseLost) {
          leaseExpiresAt = renewedAt + LOCK_TTL_SECONDS * 1000;
        }
      } catch (error) {
        deps.logger.warn({ err: error }, 'Profile deletion lock not renewed');
      }
    }, LOCK_RENEW_MS);
    try {
      await work();
      return true;
    } finally {
      clearInterval(renewal);
      await releaseLockScript(deps.redis, [LOCK_KEY], [lockId]);
    }
  }

  async function runPass(pass: DeletionPass, run: Run): Promise<void> {
    while (run.failedProjects.size < MAX_FAILED_PROJECTS_PER_RUN) {
      const requests = await nextBatch(pass, run);
      const [first] = requests;
      if (!first) {
        return;
      }
      const { projectId } = first;
      const details = { projectId, pass, count: requests.length };
      try {
        await deletePeople(projectId, pass, requests);
        deps.logger.info(details, 'Profile deletion pass complete');
      } catch (error) {
        deps.logger.error(
          { ...describeError(error), ...details, attempts: first.attempts + 1 },
          'Profile deletion pass failed'
        );
        // Another worker has the requests now.
        assertLease();
        run.failedProjects.add(projectId);
        await postpone(requests);
      }
    }
  }

  /** Requests of one project that failed equally often, untried ones first. */
  async function nextBatch(
    pass: DeletionPass,
    run: Run
  ): Promise<DeletionRequest[]> {
    const { startedAt, failedProjects } = run;
    const isOldEnough =
      pass === 'first'
        ? { requestedAt: { lte: startedAt } }
        : {
            hiddenAt: {
              lte: new Date(startedAt.getTime() - SECOND_PASS_DELAY_MS),
            },
          };
    const due = {
      ...isOldEnough,
      status: STATUS_BEFORE[pass],
      profileId: { not: null },
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: startedAt } }],
    };
    const first = await deps.db.profileDeletion.findFirst({
      where: { ...due, projectId: { notIn: [...failedProjects] } },
      orderBy: [{ attempts: 'asc' }, { requestedAt: 'asc' }],
      select: { projectId: true, attempts: true },
    });
    if (!first) {
      return [];
    }
    const rows = await deps.db.profileDeletion.findMany({
      where: { ...due, ...first },
      orderBy: { requestedAt: 'asc' },
      take: Math.max(1, Math.floor(MAX_BATCH_SIZE / 2 ** first.attempts)),
    });
    if (rows.length === 0) {
      // Asked for again since the lookup, so it waits for the next run.
      return nextBatch(pass, run);
    }
    return limitToOneList(
      rows.filter((row): row is typeof row & { profileId: string } =>
        Boolean(row.profileId)
      )
    );
  }

  async function postpone(requests: DeletionRequest[]): Promise<void> {
    const attempts = requests[0]?.attempts ?? 0;
    const delay = Math.min(
      RETRY_BASE_DELAY_MS * 2 ** attempts,
      RETRY_MAX_DELAY_MS
    );
    await deps.db.profileDeletion.updateMany({
      where: { id: { in: requests.map((row) => row.id) } },
      data: {
        attempts: { increment: 1 },
        nextAttemptAt: new Date(Date.now() + delay),
      },
    });
  }

  async function deletePeople(
    projectId: string,
    pass: DeletionPass,
    requests: DeletionRequest[]
  ): Promise<void> {
    const profiles = latestCutoffs(requests);

    const tables = await findStorageTables(
      deps,
      PROJECT_TABLES.map((table) => table.name)
    );

    // What is queued now is then found and deleted like everything else.
    const { event, aiEvent, replay, profileBackfill } = deps.buffers;
    await event.flushPendingOrThrow();
    for (const buffer of [event, aiEvent, replay, profileBackfill]) {
      await buffer.flushQueued();
    }

    const unsampled = { projectId, pass, profiles, notReturned: [] };
    const cutoffs = await deleteSessions(unsampled, requests, tables);
    const batch = await deleteProfiles(unsampled, tables);
    // Before the view it is looked up in, or a crash would lose the values.
    await deletePropertyValues(batch, cutoffs, tables);
    for (const { name } of PROJECT_TABLES) {
      if (name !== TABLE_NAMES.sessions && name !== TABLE_NAMES.profiles) {
        await deleteFromTable(name, batch, cutoffs, tables);
      }
    }
    await deleteNotifications(projectId, profiles, cutoffs);
    await deleteDeadLetters(projectId, profiles, cutoffs);

    await finish(pass, requests);
  }

  /**
   * The sessions that are the person's own. A shared device can log a second
   * person in during one session; it then belongs to whoever came last, also
   * when an earlier run already saved it as the first person's.
   */
  async function findSessions(
    projectId: string,
    profiles: CutoffById,
    requests: DeletionRequest[],
    deadline: Deadline
  ): Promise<Sessions> {
    const candidates = await readRows<{
      session_id: string;
      profile_id: string;
    }>(deps, candidateSessionsQuery(projectId, profiles), deadline);
    const saved = new Map(
      requests.flatMap(({ profileId, sessionIds }) =>
        sessionIds.map((id) => [id, profileId] as const)
      )
    );
    const owners = new Map([
      ...saved,
      ...candidates.map((row) => [row.session_id, row.profile_id] as const),
    ]);
    const devices = new Set(profiles.keys());
    for (const ids of chunkIds([...owners.keys()])) {
      const rows = await readRows<{
        id: string;
        owner: string;
        device: string;
        started_at: string;
      }>(deps, sessionOwnersQuery(projectId, ids), deadline);
      for (const { id, owner, device, started_at } of rows) {
        devices.add(device);
        const cutoff = profiles.get(owner);
        const isKept =
          cutoff &&
          !saved.has(id) &&
          convertClickhouseDateToJs(started_at) > cutoff;
        if (cutoff && !isKept) {
          owners.set(id, owner);
        } else if (owner !== device) {
          owners.delete(id);
        }
      }
    }
    return { owners, devices };
  }

  async function settleInserts(): Promise<void> {
    const { clickhouseClustered, buffers } = deps.config;
    if (clickhouseClustered || buffers.asyncInserts) {
      await new Promise((resolve) => setTimeout(resolve, INSERT_SETTLE_MS));
    }
  }

  /**
   * Rows ClickHouse refused wait in each buffer's dead-letter list. Every one
   * that names a deleted person or one of their sessions goes, whatever its
   * time: they are kept for diagnosis only. A replay names only its session,
   * which may be known only from a refused session or event row.
   */
  async function deleteDeadLetters(
    projectId: string,
    profiles: CutoffById,
    sessions: CutoffById
  ): Promise<void> {
    const sessionIds = new Set(sessions.keys());
    const { event, profile, session, aiEvent, replay } = deps.buffers;
    const owned: [
      Pick<typeof event, 'removeDeadLetters'>,
      DeadLetterIdentity,
    ][] = [
      [profile, { profile: ['id'], session: [] }],
      [session, { profile: ['profile_id'], session: ['id'] }],
      [event, { profile: ['profile_id'], session: ['session_id'] }],
      [aiEvent, { profile: ['profile_id'], session: ['session_id'] }],
    ];
    for (const [buffer, identity] of owned) {
      const removed = await buffer.removeDeadLetters((row) =>
        namesDeleted(row, projectId, identity, profiles, sessionIds)
      );
      for (const row of removed) {
        for (const id of fieldValues(row, identity.session)) {
          sessionIds.add(id);
        }
      }
    }
    await replay.removeDeadLetters((row) =>
      namesDeleted(
        row,
        projectId,
        { profile: [], session: ['session_id'] },
        profiles,
        sessionIds
      )
    );
  }

  async function findNotReturned(
    projectId: string,
    profiles: CutoffById,
    deadline: Deadline
  ): Promise<string[]> {
    const rows = await readRows<{ profile_id: string }>(
      deps,
      returnedProfilesQuery(projectId, profiles),
      deadline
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
    requests: DeletionRequest[],
    tables: Map<string, StorageTable>
  ): Promise<CutoffById> {
    const { projectId, pass, profiles } = batch;
    const buffer = deps.buffers.session;
    return buffer.whileFlushPaused(
      async () => {
        const deadline = deadlineIn(MAX_PAUSE_MS);
        await settleInserts();
        const sessions = await findSessions(
          projectId,
          profiles,
          requests,
          deadline
        );
        await endLiveSessions(batch, sessions);
        await saveSessionIds(pass, sessions, requests);
        const cutoffs = sessionCutoffs(sessions, profiles);
        await buffer.removeQueuedSessions(projectId, cutoffs);
        await deleteFromTable(
          TABLE_NAMES.sessions,
          batch,
          cutoffs,
          tables,
          deadline
        );
        return cutoffs;
      },
      { flushFirst: true }
    );
  }

  /**
   * Ingest reads a live session and writes it back in two steps, so an event in
   * between can bring one back. Looks again until none does.
   */
  async function endLiveSessions(
    { projectId, profiles }: DeletionBatch,
    sessions: Sessions
  ): Promise<void> {
    const { owners } = sessions;
    for (let round = 0; round < LIVE_SESSION_MAX_ROUNDS; round++) {
      let ended = 0;
      for (const session of await findLiveSessions(
        projectId,
        profiles,
        sessions
      )) {
        const { id, profile_id, device_id } = session;
        const isAnonymous = profile_id === device_id;
        const person = isAnonymous ? owners.get(id) : profile_id;
        const cutoff = person && profiles.get(person);
        if (!(person && cutoff)) {
          // Someone else logged in since the session was read.
          owners.delete(id);
          continue;
        }
        if (convertClickhouseDateToJs(session.created_at) > cutoff) {
          if (owners.get(id) !== person) {
            owners.delete(id);
          }
          continue;
        }
        owners.set(id, person);
        await suppressSessionEnd(
          deps.redis,
          session,
          resolveSessionTimeoutMs(deps.config)
        );
        await deps.buffers.session.cleanup({
          projectId,
          deviceId: device_id,
          sessionId: id,
          profileId: profile_id,
        });
        ended += 1;
      }
      if (ended === 0 && round > 0) {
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
      found
        .flat()
        .flatMap((session) => (session ? [[session.id, session] as const] : []))
    );
    return [...live.values()];
  }

  /** Before the first delete: the rows that lead to the sessions go with it. */
  async function saveSessionIds(
    pass: DeletionPass,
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
      await deps.db.profileDeletion.updateMany({
        where: { id, status: STATUS_BEFORE[pass] },
        data: { sessionIds: sessionsByPerson.get(profileId) ?? [] },
      });
    }
  }

  /**
   * A flush merges a profile with its stored version, so none may run now. Who
   * came back is looked up in here too: their new profile cannot land between
   * the lookup and the delete.
   */
  async function deleteProfiles(
    batch: DeletionBatch,
    tables: Map<string, StorageTable>
  ): Promise<DeletionBatch> {
    const { projectId, profiles } = batch;
    return deps.buffers.profile.whileFlushPaused(async () => {
      const deadline = deadlineIn(MAX_PAUSE_MS);
      await deps.buffers.event.flushPendingOrThrow();
      await deps.buffers.event.flushQueued();
      await settleInserts();
      const sampled = {
        ...batch,
        notReturned: await findNotReturned(projectId, profiles, deadline),
      };
      await deps.buffers.profile.forget(projectId, profiles);
      await deleteFromTable(
        TABLE_NAMES.profiles,
        sampled,
        new Map(),
        tables,
        deadline
      );
      return sampled;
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
      const rows = await readRows<{ hash: string }>(
        deps,
        uniquePropertyValuesQuery(projectId, profiles, sessions)
      );
      for (const row of rows) {
        hashes.add(row.hash);
      }
    }
    for (const part of chunkIds([...hashes])) {
      await deleteRows(deps, table, propertyValueRows(projectId, part), {
        beforeDelete: assertLease,
      });
    }
  }

  async function deleteFromTable(
    name: string,
    batch: DeletionBatch,
    cutoffs: CutoffById,
    tables: Map<string, StorageTable>,
    deadline?: Deadline
  ): Promise<void> {
    assertLease();
    const storage = tables.get(name);
    const table = PROJECT_TABLES.find((candidate) => candidate.name === name);
    if (!(storage && table)) {
      return;
    }
    for (const rows of [
      profileRows(table, batch),
      profileListRows(table, batch),
    ]) {
      if (rows) {
        await deleteRows(deps, storage, rows, {
          deadline,
          beforeDelete: assertLease,
        });
      }
    }
    for (const sessions of chunkSessions(cutoffs)) {
      const bySession = sessionRows(table, batch.projectId, sessions);
      if (bySession) {
        await deleteRows(deps, storage, bySession, {
          deadline,
          beforeDelete: assertLease,
        });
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
    assertLease();
    await deps.db.profileDeletion.updateMany({
      where: {
        status: STATUS_BEFORE[pass],
        // Asked for again meanwhile: the new cut-off needs a pass of its own.
        OR: requests.map(({ id, requestedAt }) => ({ id, requestedAt })),
      },
      data:
        pass === 'first'
          ? {
              status: 'hidden',
              hiddenAt: new Date(),
              attempts: 0,
              nextAttemptAt: null,
            }
          : {
              status: 'done',
              completedAt: new Date(),
              profileId: null,
              sessionIds: [],
            },
    });
  }

  return { request, get, findOpen, runDue, purgeDeletedRows };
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
    const escaped = id.replace(ESCAPED_IN_PARAMETER, '\\$&');
    // As the client encodes it: `encodeURIComponent` leaves quotes alone.
    const size = new URLSearchParams({ id: `'${escaped}',` }).toString().length;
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
