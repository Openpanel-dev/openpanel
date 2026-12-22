// The conversion statement as a pure `sql` fragment.
//
// Cluster note: `events`, `profiles` and `groups` are Distributed on Cloud. The
// profile / group / cohort joins are LEFT ANY JOIN and run under the client's
// `distributed_product_mode: 'allow'`; the profile join's id set is `GLOBAL IN`.

import { type SqlFragment, sql } from '@openpanel/db/src/clickhouse/sql';
import type { IInterval } from '../../report/report.constants';
import { compiledText } from './compiled';
import {
  buildGroupsQuery,
  CHART_TABLE,
  latestProfileValue,
  profileIdsInWindow,
} from './field-resolution';

/** windowFunnel counts a conversion when both steps fired. */
const CONVERTED_STEP_COUNT = 2;
const CONVERSION_RATE_DECIMALS = 2;

/** The two grouping keys the funnel may be computed per — a closed set. */
const CONVERSION_GROUPS = ['session_id', 'profile_id'] as const;
export type ConversionGroup = (typeof CONVERSION_GROUPS)[number];

function intervalBucket(interval: IInterval): SqlFragment {
  switch (interval) {
    case 'minute':
      return sql`toStartOfMinute(created_at)`;
    case 'hour':
      return sql`toStartOfHour(created_at)`;
    case 'week':
      return sql`toStartOfWeek(toDateTime(created_at))`;
    case 'month':
      return sql`toStartOfMonth(toDateTime(created_at))`;
    default:
      return sql`toStartOfDay(created_at)`;
  }
}

export interface ConversionQueryInput {
  projectId: string;
  startDate: string;
  endDate: string;
  interval: IInterval;
  group: ConversionGroup;
  /** Funnel window in seconds. */
  funnelWindowSeconds: number;
  /** Each step's event-name condition (`null` matches every event). */
  firstEventMatch: SqlFragment | null;
  secondEventMatch: SqlFragment | null;
  /** Names both steps read, for the row pre-filter; `'*'` disables it. */
  eventNames: string[];
  /** Compiled filters per step (`null` when the step has no filters). */
  firstEventWhere: SqlFragment | null;
  secondEventWhere: SqlFragment | null;
  /** Compiled `<expr> as b_<index>` breakdown selects. */
  breakdownSelects: SqlFragment[];
  /** Compiled breakdown expressions, as written in the inner GROUP BY. */
  breakdownExpressions: SqlFragment[];
  /**
   * Compiled expressions of the event properties both steps must share a
   * value of. Empty or absent means no hold.
   */
  holdExpressions?: SqlFragment[];
  /** Profile columns to select in the LEFT ANY JOIN, or [] for no join. */
  profileJoinFields: string[];
  needsGroupArrayJoin: boolean;
  /** Compiled cohort join clauses. */
  cohortJoins: SqlFragment[];
}

function stepCondition(
  match: SqlFragment | null,
  where: SqlFragment | null
): SqlFragment {
  const parts = [match, where].filter((part) => part !== null);
  return parts.length > 0 ? sql`(${sql.join(parts, ' AND ')})` : sql`1`;
}

function profileJoin(
  fields: string[],
  projectId: string,
  activeProfiles: SqlFragment
): SqlFragment {
  if (fields.length === 0) {
    return sql.empty;
  }
  // Aliased back to the column name so profile.properties works directly.
  const columns = fields.map((field) =>
    field === 'id'
      ? sql.id(field)
      : sql`${latestProfileValue(field, sql.id(field))} AS ${sql.id(field)}`
  );
  return sql`LEFT ANY JOIN (
        SELECT ${sql.join(columns)}
        FROM ${sql.id(CHART_TABLE.profiles)}
        WHERE project_id = ${sql.string(projectId)} AND ${activeProfiles}
        GROUP BY id
      ) as profile ON profile.id = profile_id`;
}

function groupJoin(needed: boolean, projectId: string): SqlFragment {
  return needed
    ? sql`ARRAY JOIN groups AS _group_id LEFT ANY JOIN (${buildGroupsQuery(projectId)}) AS _g ON _g.id = _group_id`
    : sql.empty;
}

/**
 * Folds the per-(group, held values) rows back to one per group and breakdown,
 * so `total_first` counts a group once. Ties go to the chain that started
 * first. Columns are qualified because the aliases reuse their names.
 */
function collapseHeldRows(
  groupKey: SqlFragment,
  breakdownAliases: SqlFragment[],
  holdCount: number,
  funnelRows: SqlFragment
): SqlFragment {
  const keys = [groupKey, ...breakdownAliases];
  const heldValues = Array.from({ length: holdCount }, (_, index) =>
    compiledText(`held.h_${index}`)
  );
  const rank = sql`(${sql.join([
    sql`held.steps`,
    sql`-toUnixTimestamp64Milli(held.started_at)`,
    ...heldValues,
  ])})`;
  return sql`SELECT
          ${sql.join(keys)},
          argMax(held.event_day, ${rank}) AS event_day,
          max(held.steps) AS steps
        FROM ${funnelRows} AS held
        GROUP BY ${sql.join(keys)}`;
}

/** One windowFunnel scan per bucket. */
export function conversionQuery(input: ConversionQueryInput): SqlFragment {
  const {
    projectId,
    startDate,
    endDate,
    interval,
    group,
    funnelWindowSeconds,
    firstEventMatch,
    secondEventMatch,
    eventNames,
    firstEventWhere,
    secondEventWhere,
    breakdownSelects,
    breakdownExpressions,
    holdExpressions = [],
    profileJoinFields,
    needsGroupArrayJoin,
    cohortJoins,
  } = input;

  const sessionFilter =
    group === 'session_id' ? sql`AND events.session_id != ''` : sql.empty;
  const groupKey = sql.id(group, CONVERSION_GROUPS);
  const breakdownAliases = breakdownSelects.map((_, index) =>
    compiledText(`b_${index}`)
  );
  const outerKeys = [sql`event_day`, ...breakdownAliases];
  const converted = sql`countIf(steps >= ${sql.uint64(CONVERTED_STEP_COUNT)})`;
  const dateRange = sql`created_at BETWEEN toDateTime(${sql.string(startDate)}) AND toDateTime(${sql.string(endDate)})`;
  const activeProfiles = profileIdsInWindow({
    projectId,
    eventNames,
    window: [dateRange],
  });

  const outerSelect = sql.join([
    sql`event_day`,
    ...breakdownAliases,
    sql`uniqExact(${groupKey}) AS total_first`,
    sql`${converted} AS conversions`,
    sql`round(100.0 * ${converted} / uniqExact(${groupKey}), ${sql.uint64(CONVERSION_RATE_DECIMALS)}) AS conversion_rate_percentage`,
  ]);

  const innerSelects = [
    ...breakdownSelects,
    ...holdExpressions.map(
      (expression, index) => sql`${expression} AS ${compiledText(`h_${index}`)}`
    ),
    ...(holdExpressions.length > 0 ? [sql`min(created_at) AS started_at`] : []),
  ];
  const innerBreakdownSelects =
    innerSelects.length > 0 ? sql`${sql.join(innerSelects)},` : sql.empty;
  const innerGroupBy = [...breakdownExpressions, ...holdExpressions];
  const innerBreakdownGroupBy =
    innerGroupBy.length > 0 ? sql`, ${sql.join(innerGroupBy)}` : sql.empty;

  const funnelRows = sql`(SELECT
          ${groupKey},
          any(${intervalBucket(interval)}) as event_day,
          ${innerBreakdownSelects}
          windowFunnel(${sql.uint64(funnelWindowSeconds)})(
            toDateTime(created_at),
            ${stepCondition(firstEventMatch, firstEventWhere)},
            ${stepCondition(secondEventMatch, secondEventWhere)}
          ) as steps
        FROM ${sql.id(CHART_TABLE.events)}
        ${profileJoin(profileJoinFields, projectId, activeProfiles)}
        ${groupJoin(needsGroupArrayJoin, projectId)}
        ${sql.join(cohortJoins, ' ')}
        WHERE project_id = ${sql.string(projectId)}
          ${sessionFilter}
          ${eventNames.includes('*') ? sql.empty : sql`AND events.name IN ${sql.array('String', eventNames)}`}
          AND ${dateRange}
        GROUP BY ${groupKey}${innerBreakdownGroupBy})`;

  return sql`SELECT ${outerSelect} FROM (
        ${holdExpressions.length > 0 ? collapseHeldRows(groupKey, breakdownAliases, holdExpressions.length, funnelRows) : funnelRows}
      ) WHERE steps > 0 GROUP BY ${sql.join(outerKeys)} ORDER BY ${sql.join(outerKeys.map((key) => sql`${key} ASC`))}`;
}
