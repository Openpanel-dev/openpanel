// A light delete only marks rows as gone. They stay on disk until their part is
// merged, which for an old month may never happen, so the marks are applied by
// hand: each marked part is rewritten without its deleted rows.

import { sql } from '@openpanel/db/src/clickhouse/sql';
import { chQuery } from '../../../ch-query';
import {
  type Deadline,
  type StorageDeps,
  type StorageTable,
  waitForMutations,
} from './deletion-storage';

/**
 * Applies every mark on `tables`, one table at a time. A table that fails does
 * not hold up the others; the first failure is thrown at the end. Anything a
 * killed run left behind is either still running, and waited for, or still
 * marked, and applied again.
 */
export async function removeMarkedRows(
  deps: StorageDeps,
  tables: Iterable<StorageTable>,
  { deadline, beforeApply }: { deadline: Deadline; beforeApply: () => void }
): Promise<void> {
  let failure: unknown;
  for (const table of tables) {
    try {
      await removeFromTable(deps, table, { deadline, beforeApply });
    } catch (error) {
      // Goes on only while this worker may still rewrite.
      beforeApply();
      failure ??= error;
      deps.logger.error({ table: table.name }, 'Hidden rows not rewritten');
    }
  }
  if (failure) {
    throw failure;
  }
}

async function removeFromTable(
  deps: StorageDeps,
  table: StorageTable,
  { deadline, beforeApply }: { deadline: Deadline; beforeApply: () => void }
): Promise<void> {
  if ((await markedPartitions(deps, table)).length === 0) {
    return;
  }
  // A delete or a killed run's rewrite may still be at work on it.
  await waitForMutations(deps, table, deadline);
  const partitions = await markedPartitions(deps, table);
  const startedAt = performance.now();
  for (const partitionId of partitions) {
    beforeApply();
    if (performance.now() >= deadline) {
      throw new Error(`Purge of ${table.name} ran out of time`);
    }
    await applyMarks(deps, table, partitionId);
  }
  await waitForMutations(deps, table, deadline);
  deps.logger.info(
    {
      table: table.name,
      partitions: partitions.length,
      durationMs: Math.round(performance.now() - startedAt),
    },
    'Hidden rows rewritten out of their parts'
  );
}

/** Partitions with a marked part on any node. */
async function markedPartitions(
  deps: StorageDeps,
  { storage }: StorageTable
): Promise<string[]> {
  const parts = deps.config.clickhouseClustered
    ? sql`clusterAllReplicas('{cluster}', system.parts)`
    : sql`system.parts`;
  const rows = await chQuery<{ partition_id: string }>(
    deps,
    sql`
      SELECT DISTINCT partition_id FROM ${parts}
      WHERE database = currentDatabase() AND table = ${sql.string(storage)}
        AND active AND has_lightweight_delete
      ORDER BY partition_id
    `
  );
  return rows.map((row) => row.partition_id);
}

/** Rewrites only the marked parts of the partition, in the background. */
async function applyMarks(
  deps: StorageDeps,
  { storage }: StorageTable,
  partitionId: string
): Promise<void> {
  const target = deps.config.clickhouseClustered
    ? sql`${sql.identifier(storage)} ON CLUSTER '{cluster}'`
    : sql`${sql.identifier(storage)}`;
  await deps.ch.command({
    ...sql`ALTER TABLE ${target} APPLY DELETED MASK IN PARTITION ID ${sql.string(partitionId)}`.toStatement(),
    clickhouse_settings: { mutations_sync: '0' },
  });
}
