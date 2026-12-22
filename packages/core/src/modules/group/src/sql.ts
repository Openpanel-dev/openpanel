// Cluster note: `groups`, `profiles` and `events` are Distributed on Cloud. No
// query here carries an `IN (subquery)`; the `IN` lists bind as `Array(String)`
// params, which is a literal list to the planner.

import { type SqlFragment, sql } from '@openpanel/db/src/clickhouse/sql';
import {
  DEFAULT_GROUP_MEMBER_SORT,
  type GroupMemberSortColumn,
  type GroupMemberSortOrder,
} from '../group.constants';

const TABLE = {
  groups: 'groups',
  profiles: 'profiles',
  events: 'events',
} as const;

/** The one table name `group.service.ts` needs outside a query fragment. */
export const GROUPS_TABLE = TABLE.groups;

const GROUP_COLUMNS = sql`project_id, id, type, name, properties, created_at, version`;

function optional(
  condition: boolean | string | undefined | null,
  fragment: () => SqlFragment
): SqlFragment {
  return condition ? fragment() : sql.empty;
}

function liveGroupsCondition(query: {
  projectId: string;
  type?: string;
  search?: string;
}): SqlFragment {
  return sql`project_id = ${sql.string(query.projectId)} AND deleted = 0${optional(
    query.type,
    () => sql` AND type = ${sql.string(query.type as string)}`
  )}${optional(query.search, () => {
    const pattern = sql.string(`%${query.search}%`);
    return sql` AND (name ILIKE ${pattern} OR id ILIKE ${pattern})`;
  })}`;
}

export function groupByIdQuery(query: {
  id: string;
  projectId: string;
}): SqlFragment {
  return sql`
    SELECT ${GROUP_COLUMNS}
    FROM ${sql.id(TABLE.groups)} FINAL
    WHERE project_id = ${sql.string(query.projectId)}
      AND id = ${sql.string(query.id)}
      AND deleted = 0
  `;
}

export interface GroupListQuery {
  projectId: string;
  take: number;
  offset: number;
  search?: string;
  type?: string;
}

export function groupListQuery(query: GroupListQuery): SqlFragment {
  return sql`
    SELECT ${GROUP_COLUMNS}
    FROM ${sql.id(TABLE.groups)} FINAL
    WHERE ${liveGroupsCondition(query)}
    ORDER BY created_at DESC
    LIMIT ${sql.uint64(query.take)}
    OFFSET ${sql.uint64(query.offset)}
  `;
}

export function groupListCountQuery(query: {
  projectId: string;
  type?: string;
  search?: string;
}): SqlFragment {
  return sql`
    SELECT count() as count
    FROM ${sql.id(TABLE.groups)} FINAL
    WHERE ${liveGroupsCondition(query)}
  `;
}

export function groupTypesQuery(projectId: string): SqlFragment {
  return sql`
    SELECT DISTINCT type
    FROM ${sql.id(TABLE.groups)} FINAL
    WHERE project_id = ${sql.string(projectId)}
      AND deleted = 0
  `;
}

export function groupPropertyKeysQuery(projectId: string): SqlFragment {
  return sql`
    SELECT DISTINCT arrayJoin(mapKeys(properties)) as key
    FROM ${sql.id(TABLE.groups)} FINAL
    WHERE project_id = ${sql.string(projectId)}
      AND deleted = 0
  `;
}

/**
 * Identified members only: anonymous events carry `profile_id = device_id`.
 * `hasAny` repeats the `g IN` test on the base row so it can run as a
 * PREWHERE; the alias test alone reads every event of the project.
 */
export function groupStatsQuery(query: {
  projectId: string;
  groupIds: readonly string[];
}): SqlFragment {
  const groupIds = sql.array('String', query.groupIds);
  return sql`
    SELECT
      g AS group_id,
      uniqExact(profile_id) AS member_count,
      max(created_at) AS last_active_at
    FROM ${sql.id(TABLE.events)}
    ARRAY JOIN groups AS g
    WHERE project_id = ${sql.string(query.projectId)}
      AND hasAny(groups, ${groupIds})
      AND g IN ${groupIds}
      AND profile_id != device_id
    GROUP BY g
  `;
}

export function groupsByIdsQuery(query: {
  projectId: string;
  ids: readonly string[];
}): SqlFragment {
  return sql`
    SELECT ${GROUP_COLUMNS}
    FROM ${sql.id(TABLE.groups)} FINAL
    WHERE project_id = ${sql.string(query.projectId)}
      AND id IN ${sql.array('String', query.ids)}
      AND deleted = 0
  `;
}

export interface GroupMemberProfilesQuery {
  projectId: string;
  groupId: string;
  take: number;
  offset: number;
  /** Already trimmed by the caller; empty means no search clause. */
  search?: string;
  sortBy?: GroupMemberSortColumn;
  sortOrder?: GroupMemberSortOrder;
}

const MEMBER_SORT_EXPRESSIONS: Record<GroupMemberSortColumn, SqlFragment> = {
  createdAt: sql`created_at`,
  lastSeenAt: sql`newest_seen_at`,
};

/**
 * The profiles whose newest version belongs to the group, with their first and
 * last seen. `newest_seen_at` is not named `last_seen_at`: that alias would
 * replace the raw column inside the `argMax` calls. The raw-row `has()` is a
 * superset (the surviving version is one of the rows), so the GROUP BY only
 * sees candidates, matched on a hash so the set stays small; `having` adds
 * conditions on the newest version.
 */
function groupMembers(
  projectId: string,
  groupId: string,
  having: SqlFragment[] = []
): SqlFragment {
  const project = sql`project_id = ${sql.string(projectId)}`;
  const group = sql.string(groupId);
  return sql`
    SELECT
      id,
      argMax(created_at, last_seen_at) AS created_at,
      max(last_seen_at) AS newest_seen_at
    FROM ${sql.id(TABLE.profiles)}
    WHERE ${project}
      AND cityHash64(id) IN (SELECT cityHash64(id) FROM ${sql.id(TABLE.profiles)} WHERE ${project} AND has(groups, ${group}))
    GROUP BY id
    HAVING ${sql.join([sql`has(argMax(groups, last_seen_at), ${group})`, ...having], ' AND ')}`;
}

/** Member ids plus the window total, so one round trip pages and counts. */
export function groupMemberProfilesQuery(
  query: GroupMemberProfilesQuery
): SqlFragment {
  const search = query.search
    ? [
        (() => {
          const pattern = sql.string(`%${query.search}%`);
          return sql`(argMax(email, last_seen_at) ILIKE ${pattern} OR argMax(first_name, last_seen_at) ILIKE ${pattern} OR argMax(last_name, last_seen_at) ILIKE ${pattern})`;
        })(),
      ]
    : [];
  const sortExpression =
    MEMBER_SORT_EXPRESSIONS[query.sortBy ?? DEFAULT_GROUP_MEMBER_SORT.sortBy];
  const sortDirection =
    (query.sortOrder ?? DEFAULT_GROUP_MEMBER_SORT.sortOrder) === 'asc'
      ? sql`ASC`
      : sql`DESC`;
  // `id` breaks ties, so a member is on exactly one page.
  return sql`
    SELECT
      id,
      count() OVER () AS total_count
    FROM (${groupMembers(query.projectId, query.groupId, search)})
    ORDER BY ${sortExpression} ${sortDirection}, id
    LIMIT ${sql.uint64(query.take)}
    OFFSET ${sql.uint64(query.offset)}
  `;
}

export function groupEventMetricsQuery(query: {
  projectId: string;
  groupId: string;
}): SqlFragment {
  return sql`
    SELECT
      count() AS totalEvents,
      min(created_at) AS firstSeen,
      max(created_at) AS lastSeen
    FROM ${sql.id(TABLE.events)}
    WHERE project_id = ${sql.string(query.projectId)}
      AND has(groups, ${sql.string(query.groupId)})
  `;
}

export function groupUniqueProfilesQuery(query: {
  projectId: string;
  groupId: string;
}): SqlFragment {
  return sql`
    SELECT count() AS uniqueProfiles
    FROM (${groupMembers(query.projectId, query.groupId)})
  `;
}

export function groupActivityQuery(query: {
  projectId: string;
  groupId: string;
}): SqlFragment {
  return sql`
    SELECT count() AS count, toStartOfDay(created_at) AS date
    FROM ${sql.id(TABLE.events)}
    WHERE project_id = ${sql.string(query.projectId)}
      AND has(groups, ${sql.string(query.groupId)})
    GROUP BY date
    ORDER BY date DESC
  `;
}

const MEMBER_GROWTH_WINDOW_DAYS = 30;
const MEMBER_GROWTH_FILL_FROM_DAYS_AGO = MEMBER_GROWTH_WINDOW_DAYS - 1;

export function groupMemberGrowthQuery(query: {
  projectId: string;
  groupId: string;
}): SqlFragment {
  return sql`
    SELECT
      toDate(toStartOfDay(created_at)) AS date,
      count() AS count
    FROM (${groupMembers(query.projectId, query.groupId)})
    WHERE created_at >= now() - INTERVAL ${sql.uint64(MEMBER_GROWTH_WINDOW_DAYS)} DAY
    GROUP BY date
    ORDER BY date ASC WITH FILL
      FROM toDate(now() - INTERVAL ${sql.uint64(MEMBER_GROWTH_FILL_FROM_DAYS_AGO)} DAY)
      TO toDate(now() + INTERVAL 1 DAY)
      STEP 1
  `;
}

const TOP_LIST_LIMIT = 10;

export function groupMostEventsQuery(query: {
  projectId: string;
  groupId: string;
}): SqlFragment {
  return sql`
    SELECT count() as count, name
    FROM ${sql.id(TABLE.events)}
    WHERE project_id = ${sql.string(query.projectId)}
      AND has(groups, ${sql.string(query.groupId)})
      AND name NOT IN ('screen_view', 'session_start', 'session_end')
    GROUP BY name
    ORDER BY count DESC
    LIMIT ${sql.uint64(TOP_LIST_LIMIT)}
  `;
}

export function groupPopularRoutesQuery(query: {
  projectId: string;
  groupId: string;
}): SqlFragment {
  return sql`
    SELECT count() as count, path
    FROM ${sql.id(TABLE.events)}
    WHERE project_id = ${sql.string(query.projectId)}
      AND has(groups, ${sql.string(query.groupId)})
      AND name = 'screen_view'
    GROUP BY path
    ORDER BY count DESC
    LIMIT ${sql.uint64(TOP_LIST_LIMIT)}
  `;
}
