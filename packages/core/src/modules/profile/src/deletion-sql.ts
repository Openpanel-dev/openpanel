// The statements that find and delete one batch of people in a project.
//
// Every id is passed as a value. `events`, `sessions` and the summary views are
// Distributed on a cluster, where a plain `IN (subquery)` sees one shard.

import { type SqlFragment, sql } from '@openpanel/db/src/clickhouse/sql';
import { TABLE_NAMES } from '../../../shared/ch-tables';
import type { ProjectTable } from '../../../shared/project-tables';

/** What each id may lose: rows up to its cut-off. */
export type CutoffById = ReadonlyMap<string, Date>;

export type DeletionPass = 'first' | 'second';

export interface DeletionBatch {
  projectId: string;
  pass: DeletionPass;
  profiles: CutoffById;
  /** People without a single event after their cut-off. */
  notReturned: string[];
}

/** What `createEvent` copies from an event onto its profile. */
const EVENT_PROFILE_PROPERTIES = [
  'path',
  'country',
  'city',
  'region',
  'longitude',
  'latitude',
  'os',
  'os_version',
  'browser',
  'browser_version',
  'device',
  'brand',
  'model',
  'referrer',
  'referrer_name',
  'referrer_type',
];

const VIEWS_WITH_FIRST_EVENT_TIME: readonly string[] = [
  TABLE_NAMES.event_profile_summary_mv,
  TABLE_NAMES.event_property_profile_summary_mv,
];

const isAnonymous = sql`(profile_id = device_id OR profile_id = '')`;

const inProject = (projectId: string) =>
  sql`project_id = ${sql.string(projectId)}`;

/** `column` holds one of the ids and `time` is at or before that id's cut-off. */
function withinCutoff(
  column: string,
  time: SqlFragment,
  cutoffs: CutoffById
): SqlFragment {
  const ids = sql.array('String', [...cutoffs.keys()]);
  const millis = sql.array(
    'Int64',
    [...cutoffs.values()].map((cutoff) => cutoff.getTime())
  );
  const id = sql.id(column);
  return sql`(${id} IN ${ids} AND toUnixTimestamp64Milli(toDateTime64(${time}, 3)) <= transform(${id}, ${ids}, ${millis}, toInt64(0)))`;
}

/**
 * The rows of `table` that carry a profile id of the batch, or `null` when the
 * table has none or must wait for the second pass.
 */
export function profileRows(
  table: ProjectTable,
  batch: DeletionBatch
): SqlFragment | null {
  const column = table.personColumns.profileId;
  if (!column) {
    return null;
  }
  const rows = profileCondition(table, column, batch);
  return rows && sql`${inProject(batch.projectId)} AND ${rows}`;
}

function profileCondition(
  table: ProjectTable,
  column: string,
  batch: DeletionBatch
): SqlFragment | null {
  const { profiles } = batch;
  const ids = sql.array('String', [...profiles.keys()]);

  // A session changes hands when someone logs in. Until the cancelling row of
  // the earlier version is in, deleting that version breaks the new owner's
  // session. A day later every version has its cancelling row.
  const isSessionTable = table.personColumns.sessionId === 'id';
  if (isSessionTable && batch.pass === 'first') {
    return null;
  }

  if (table.name === TABLE_NAMES.profiles) {
    return profileTableRows(batch);
  }
  // Recomputed from the summary views every 30 minutes, so a person who came
  // back is added again.
  if (table.name === TABLE_NAMES.cohort_members) {
    return sql`${sql.id(column)} IN ${ids}`;
  }
  if (VIEWS_WITH_FIRST_EVENT_TIME.includes(table.name)) {
    return withinCutoff(
      column,
      sql`finalizeAggregation(first_event_time)`,
      profiles
    );
  }
  if (table.name === TABLE_NAMES.cohort_events_mv) {
    return dailyCountRows(batch);
  }
  return withinCutoff(column, sql`created_at`, profiles);
}

/**
 * A profile row merges what is known so far and keeps its first `created_at`,
 * so the first pass takes every version. In the second pass a younger row is
 * either someone who came back, or one a late event of a deleted session wrote.
 */
function profileTableRows({
  pass,
  profiles,
  notReturned,
}: DeletionBatch): SqlFragment {
  const ids = sql.array('String', [...profiles.keys()]);
  if (pass === 'first') {
    return sql`id IN ${ids}`;
  }
  return sql`(${withinCutoff('id', sql`created_at`, profiles)} OR (
    id IN ${sql.array('String', notReturned)}
    AND first_name = '' AND last_name = '' AND email = '' AND avatar = ''
    AND empty(groups)
    AND hasAll(${sql.array('String', EVENT_PROFILE_PROPERTIES)}, mapKeys(properties))
  ))`;
}

/**
 * This view only knows the day, so on the day of the cut-off a returning
 * person's new events share a row with the deleted ones.
 */
function dailyCountRows({
  pass,
  profiles,
  notReturned,
}: DeletionBatch): SqlFragment {
  const earlierDays = new Map(
    [...profiles].map(([id, cutoff]) => [
      id,
      new Date(startOfUtcDay(cutoff).getTime() - 1),
    ])
  );
  const sameDay =
    pass === 'first'
      ? profiles
      : new Map([...profiles].filter(([id]) => notReturned.includes(id)));
  return sql`(${withinCutoff('profile_id', sql`created_at`, earlierDays)} OR ${withinCutoff('profile_id', sql`created_at`, sameDay)})`;
}

function startOfUtcDay(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
}

/** The rows of `table` that belong to the person's sessions. */
export function sessionRows(
  table: ProjectTable,
  projectId: string,
  sessions: CutoffById
): SqlFragment | null {
  const column = table.personColumns.sessionId;
  if (!column) {
    return null;
  }
  // `started_at` is the browser's clock, and half a replay is worth nothing.
  if (table.name === TABLE_NAMES.session_replay_chunks) {
    return sql`${inProject(projectId)} AND ${sql.id(column)} IN ${sql.array('String', [...sessions.keys()])}`;
  }
  const rows = sql`${inProject(projectId)} AND ${withinCutoff(column, sql`created_at`, sessions)}`;
  const isSessionTable = column === 'id';
  return isSessionTable ? rows : sql`${rows} AND ${isAnonymous}`;
}

/**
 * The rows of `table` that list a person of the batch among others. Only cohort
 * metadata does, and that is recomputed with its count.
 */
export function profileListRows(
  table: ProjectTable,
  { projectId, profiles }: DeletionBatch
): SqlFragment | null {
  const column = table.personColumns.profileIds;
  return column
    ? sql`${inProject(projectId)} AND hasAny(${sql.id(column)}, ${sql.array('String', [...profiles.keys()])})`
    : null;
}

// As text: a UInt64 does not survive the trip through a JavaScript number.
const propertyValueHash = sql`toString(cityHash64(name, property_key, property_value))`;

export function propertyValueRows(
  projectId: string,
  hashes: string[]
): SqlFragment {
  return sql`${inProject(projectId)} AND ${propertyValueHash} IN ${sql.array('String', hashes)}`;
}

/**
 * Property values no other identified person has sent, as hashes: the values
 * are personal data and can be longer than a parameter may be.
 */
export function uniquePropertyValuesQuery(
  projectId: string,
  profiles: CutoffById,
  sessions: CutoffById
): SqlFragment {
  const view = sql.id(TABLE_NAMES.event_property_profile_summary_mv);
  const ids = sql.array('String', [...profiles.keys()]);
  const own = sql`
    SELECT name, property_key, property_value FROM ${view}
    WHERE ${inProject(projectId)} AND profile_id IN ${ids}
    UNION DISTINCT
    SELECT name, property_key, property_value FROM ${sql.id(TABLE_NAMES.events)}
    ARRAY JOIN mapKeys(properties) AS property_key, mapValues(properties) AS property_value
    WHERE ${inProject(projectId)} AND ${withinCutoff('session_id', sql`created_at`, sessions)} AND ${isAnonymous}
  `;
  const stillInUse = sql`
    SELECT name, property_key, property_value FROM ${view}
    WHERE ${inProject(projectId)}
      AND (name, property_key, property_value) GLOBAL IN (${own})
      AND NOT ${withinCutoff('profile_id', sql`finalizeAggregation(first_event_time)`, profiles)}
  `;
  return sql`
    SELECT DISTINCT ${propertyValueHash} AS hash
    FROM (${own})
    WHERE (name, property_key, property_value) GLOBAL NOT IN (${stillInUse})
  `;
}

/**
 * Every session a person of the batch had, whoever owns it now. Not looked up
 * in `events`: a backend's events carry a session id without having a session,
 * and share it between everyone that backend serves.
 */
export function candidateSessionsQuery(
  projectId: string,
  profiles: CutoffById
): SqlFragment {
  return sql`
    SELECT DISTINCT id AS session_id, profile_id FROM ${sql.id(TABLE_NAMES.sessions)}
    WHERE ${inProject(projectId)} AND ${withinCutoff('profile_id', sql`created_at`, profiles)}
  `;
}

export function sessionOwnersQuery(
  projectId: string,
  sessionIds: string[]
): SqlFragment {
  return sql`
    SELECT id, argMax(profile_id, version) AS owner, argMax(device_id, version) AS device,
      argMax(created_at, version) AS started_at
    FROM ${sql.id(TABLE_NAMES.sessions)}
    WHERE ${inProject(projectId)} AND id IN ${sql.array('String', sessionIds)}
    GROUP BY id
  `;
}

export function returnedProfilesQuery(
  projectId: string,
  profiles: CutoffById
): SqlFragment {
  // Lets ClickHouse skip the days before anyone in the batch could return.
  const earliestCutoff = Math.min(
    ...[...profiles.values()].map((cutoff) => cutoff.getTime())
  );
  return sql`
    SELECT DISTINCT profile_id FROM ${sql.id(TABLE_NAMES.events)}
    WHERE ${inProject(projectId)}
      AND created_at >= fromUnixTimestamp64Milli(${sql.param('Int64', earliestCutoff)})
      AND profile_id IN ${sql.array('String', [...profiles.keys()])}
      AND NOT ${withinCutoff('profile_id', sql`created_at`, profiles)}
  `;
}
