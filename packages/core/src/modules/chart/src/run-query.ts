// The chart module's one ClickHouse entry point. The client is `deps.ch`, which
// puts the request's `requestId` on the query's log line. ClickHouse's JSON
// format returns every Int*/UInt* column as a string, so a caller's
// `count: number` only holds if it is parsed back out here, as `chQuery` does.

import {
  type SqlFragment,
  toStatement,
} from '@openpanel/db/src/clickhouse/sql';
import { CANCEL_ON_CLIENT_CLOSE_SETTINGS } from '../../../ch-abortable';
import type { ServiceDeps } from '../../../services';

/** `timezone` travels as ClickHouse's `session_timezone` setting. */
export async function runQuery<T extends object>(
  deps: ServiceDeps,
  statement: SqlFragment,
  timezone?: string
): Promise<T[]> {
  const start = Date.now();
  const { query, query_params } = toStatement(statement);
  const paramNames = Object.keys(query_params);
  const result = await deps.ch.query({
    query,
    query_params: paramNames.length > 0 ? query_params : undefined,
    clickhouse_settings: timezone ? { session_timezone: timezone } : undefined,
  });
  const json = await result.json<T>();

  deps.logger.info(
    {
      query: cleanQuery(query),
      // Names only: bound values are user data and must not reach the logs.
      queryParams: paramNames.length > 0 ? paramNames : undefined,
      rows: json.rows,
      stats: json.statistics,
      elapsed: Date.now() - start,
    },
    'query info'
  );

  const keys = Object.keys(json.data[0] ?? {});
  return json.data.map((item) =>
    keys.reduce((acc, key) => {
      const meta = json.meta?.find((m) => m.name === key);
      const value = item[key as keyof T];
      acc[key as keyof T] =
        value && meta?.type.includes('Int')
          ? (Number.parseFloat(value as string) as T[keyof T])
          : value;
      return acc;
    }, {} as T)
  );
}

/**
 * `runQuery` for a result that can be too large to hold: rows are read as they
 * arrive, and an error thrown by `onRows` stops the read and the query.
 */
export async function runStreamedQuery<T extends object>(
  deps: ServiceDeps,
  statement: SqlFragment,
  timezone: string | undefined,
  onRows: (rows: T[]) => void
): Promise<void> {
  const start = Date.now();
  const { query, query_params } = toStatement(statement);
  const paramNames = Object.keys(query_params);
  const result = await deps.ch.query({
    query,
    query_params: paramNames.length > 0 ? query_params : undefined,
    clickhouse_settings: {
      ...CANCEL_ON_CLIENT_CLOSE_SETTINGS,
      // This format carries no column types to parse quoted integers by.
      output_format_json_quote_64bit_integers: 0,
      ...(timezone ? { session_timezone: timezone } : {}),
    },
    format: 'JSONEachRow',
  });

  let rowCount = 0;
  for await (const lines of result.stream()) {
    // One parse per chunk is several times faster than one per row.
    const rows: T[] = JSON.parse(
      `[${lines.map((line) => line.text).join(',')}]`
    );
    rowCount += rows.length;
    try {
      onRows(rows);
    } catch (error) {
      // Cancels the query; just leaving the loop logs a connection error.
      result.close();
      throw error;
    }
  }

  deps.logger.info(
    {
      query: cleanQuery(query),
      queryParams: paramNames.length > 0 ? paramNames : undefined,
      rows: rowCount,
      elapsed: Date.now() - start,
    },
    'query info'
  );
}

const NEWLINES = /\n/g;
const WHITESPACE_RUNS = /\s+/g;

function cleanQuery(query: string): string {
  return query.replace(NEWLINES, '').replace(WHITESPACE_RUNS, ' ').trim();
}
