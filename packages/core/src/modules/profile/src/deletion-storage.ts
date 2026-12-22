// Deletes rows on every node of ClickHouse and waits until they are gone.

import {
  PERSONAL_DATA_QUERY_SETTINGS,
  type SqlFragment,
  sql,
} from '@openpanel/db/src/clickhouse/sql';
import { chQuery } from '../../../ch-query';
import type { ServiceDeps } from '../../../services';
import { TABLE_NAMES } from '../../../shared/ch-tables';

// A small table is done in milliseconds, a large one takes most of a minute.
const FIRST_POLL_MS = 50;
const MAX_POLL_MS = 1000;
/** A rewrite of a large month runs for minutes to hours. */
const MAX_MUTATION_POLL_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/** Keeps the connection open while a large table is scanned. */
const LONG_QUERY_SETTINGS = {
  ...PERSONAL_DATA_QUERY_SETTINGS,
  send_progress_in_http_headers: 1,
  http_headers_progress_interval_ms: '10000',
} as const;

/** A moment on the `performance.now()` clock. */
export type Deadline = number;

export function deadlineIn(ms: number): Deadline {
  return performance.now() + ms;
}

export type StorageDeps = Pick<ServiceDeps, 'ch' | 'logger' | 'config'>;

export interface StorageTable {
  /** The name in `TABLE_NAMES`, for logs. */
  name: string;
  /** The table that holds the rows; a view keeps its own in a hidden one. */
  storage: string;
  /** Projections block the light delete, which only marks rows. */
  hasProjection: boolean;
}

/** A read that may scan a whole project. ClickHouse stops it at the deadline. */
export async function readRows<T extends object>(
  deps: StorageDeps,
  query: SqlFragment,
  deadline: Deadline = deadlineIn(DEFAULT_TIMEOUT_MS)
): Promise<T[]> {
  const secondsLeft = Math.ceil((deadline - performance.now()) / 1000);
  if (secondsLeft <= 0) {
    throw new Error('Profile deletion ran out of time');
  }
  return chQuery<T>(deps, query, {
    ...LONG_QUERY_SETTINGS,
    max_execution_time: secondsLeft,
  });
}

/**
 * The tables of `names` that exist; one can be missing until its migration ran.
 * Asks every node: a table only some have must fail its delete and be retried,
 * not be skipped with rows left on the others.
 */
export async function findStorageTables(
  deps: StorageDeps,
  names: string[]
): Promise<Map<string, StorageTable>> {
  const { clickhouseClustered } = deps.config;
  const suffix = clickhouseClustered ? '_replicated' : '';
  const source = clickhouseClustered
    ? sql`clusterAllReplicas('{cluster}', system.tables)`
    : sql`system.tables`;
  const rows = await chQuery<{ name: string; storage: string }>(
    deps,
    sql`
      SELECT DISTINCT name, if(engine = 'MaterializedView', concat('.inner_id.', toString(uuid)), name) AS storage
      FROM ${source}
      WHERE database = currentDatabase()
        AND name IN ${sql.array(
          'String',
          names.map((name) => `${name}${suffix}`)
        )}
    `
  );
  if (rows.length === 0) {
    // Going on would report a person as deleted without a single delete.
    throw new Error('No project tables found in ClickHouse');
  }
  const storageByName = new Map(rows.map((row) => [row.name, row.storage]));
  const tables = new Map<string, StorageTable>();
  for (const name of names) {
    const storage = storageByName.get(`${name}${suffix}`);
    if (storage) {
      tables.set(name, {
        name,
        storage,
        hasProjection: name === TABLE_NAMES.event_property_values_mv,
      });
    }
  }
  return tables;
}

/**
 * Returns once no node has a matching row left. Looks before it deletes, so
 * running it again costs one read, and never queues a delete behind another.
 * `beforeDelete` throws when this worker may no longer delete.
 */
export async function deleteRows(
  deps: StorageDeps,
  table: StorageTable,
  where: SqlFragment,
  {
    deadline = deadlineIn(DEFAULT_TIMEOUT_MS),
    beforeDelete,
  }: { deadline?: Deadline; beforeDelete: () => void }
): Promise<void> {
  let pollMs = FIRST_POLL_MS;
  while (performance.now() < deadline) {
    if (!(await hasUnfinishedMutation(deps, table))) {
      if (!(await hasRows(deps, table, where, deadline))) {
        return;
      }
      if (performance.now() >= deadline) {
        break;
      }
      beforeDelete();
      await issueDelete(deps, table, where);
    }
    const delay = pollMs;
    await new Promise((resolve) => setTimeout(resolve, delay));
    pollMs = Math.min(pollMs * 2, MAX_POLL_MS);
  }
  throw new Error(`Rows in ${table.name} were not deleted in time`);
}

/** Returns once no node runs a mutation on the table. */
export async function waitForMutations(
  deps: StorageDeps,
  table: StorageTable,
  deadline: Deadline
): Promise<void> {
  let pollMs = FIRST_POLL_MS;
  while (await hasUnfinishedMutation(deps, table)) {
    if (performance.now() >= deadline) {
      throw new Error(`Mutations on ${table.name} did not finish in time`);
    }
    const delay = pollMs;
    await new Promise((resolve) => setTimeout(resolve, delay));
    pollMs = Math.min(pollMs * 2, MAX_MUTATION_POLL_MS);
  }
}

async function issueDelete(
  deps: StorageDeps,
  { name, storage, hasProjection }: StorageTable,
  where: SqlFragment
): Promise<void> {
  const target = deps.config.clickhouseClustered
    ? sql`${sql.identifier(storage)} ON CLUSTER '{cluster}'`
    : sql`${sql.identifier(storage)}`;
  const statement = hasProjection
    ? sql`ALTER TABLE ${target} DELETE WHERE ${where}`
    : sql`DELETE FROM ${target} WHERE ${where}`;
  await deps.ch.command({
    ...statement.toStatement(),
    clickhouse_settings: {
      ...PERSONAL_DATA_QUERY_SETTINGS,
      lightweight_deletes_sync: '0',
      mutations_sync: '0',
    },
  });
  deps.logger.info({ table: name }, 'Profile deletion started a delete');
}

async function hasUnfinishedMutation(
  deps: StorageDeps,
  { storage }: StorageTable
): Promise<boolean> {
  const mutations = deps.config.clickhouseClustered
    ? sql`clusterAllReplicas('{cluster}', system.mutations)`
    : sql`system.mutations`;
  const rows = await chQuery<{ found: number }>(
    deps,
    sql`
      SELECT 1 AS found FROM ${mutations}
      WHERE database = currentDatabase() AND table = ${sql.string(storage)} AND NOT is_done
      LIMIT 1
    `
  );
  return rows.length > 0;
}

/** Asks every replica: a `Distributed` read asks one per shard. */
async function hasRows(
  deps: StorageDeps,
  { storage }: StorageTable,
  where: SqlFragment,
  deadline: Deadline
): Promise<boolean> {
  const source = deps.config.clickhouseClustered
    ? sql`clusterAllReplicas('{cluster}', currentDatabase(), ${sql.identifier(storage)})`
    : sql`${sql.identifier(storage)}`;
  const rows = await readRows<{ found: number }>(
    deps,
    sql`SELECT 1 AS found FROM ${source} WHERE ${where} LIMIT 1`,
    deadline
  );
  return rows.length > 0;
}
