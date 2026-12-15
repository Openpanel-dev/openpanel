/**
 * Project deletion against the isolated `openpanel_test` ClickHouse. The test
 * schema has none of the migration copies, so this also runs with missing
 * tables.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createClient } from '@openpanel/db/src/clickhouse/client';
import { TEST_CLICKHOUSE_URL } from '../../../../../test/databases';
import { testCoreConfig } from '../../../test/config-fixture';
import { testServiceDeps } from '../../../test/service-deps';
import { MIGRATION_COPIES, PROJECT_TABLES } from '../../shared/project-tables';
import { deleteFromClickhouse } from './organization.service';

const DELETED = 'test-delete-project';
const KEPT = 'test-delete-project-kept';
const NOW = new Date().toISOString().slice(0, 19).replace('T', ' ');
const MUTATION_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 50;

/** What a row needs beyond its project_id to be stored and reach every view. */
const ROW_VALUES: Record<string, Record<string, unknown>> = {
  events: {
    name: 'signup',
    profile_id: 'person',
    device_id: 'device',
    created_at: NOW,
    properties: { plan: 'pro' },
  },
  sessions: { sign: 1, created_at: NOW },
  session_replay_chunks: { started_at: NOW },
};

const copies = new Set(MIGRATION_COPIES.map((table) => table.name));
const tables = PROJECT_TABLES.filter((table) => !copies.has(table.name));
const ch = createClient({ url: TEST_CLICKHOUSE_URL });

async function tablesWithRows(projectId: string): Promise<string[]> {
  const found: string[] = [];
  for (const { name } of tables) {
    const result = await ch.query({
      query:
        'SELECT 1 FROM {name:Identifier} WHERE project_id = {projectId:String} LIMIT 1',
      query_params: { name, projectId },
      format: 'JSONEachRow',
    });
    if ((await result.json()).length > 0) {
      found.push(name);
    }
  }
  return found;
}

/** Deletes from materialized views are mutations that finish in the background. */
async function waitUntilDeleted(projectId: string): Promise<string[]> {
  const deadline = Date.now() + MUTATION_TIMEOUT_MS;
  let left = await tablesWithRows(projectId);
  while (left.length > 0 && Date.now() < deadline) {
    await Bun.sleep(POLL_INTERVAL_MS);
    left = await tablesWithRows(projectId);
  }
  return left;
}

async function deleteProject(projectId: string) {
  const deps = await testServiceDeps({
    ch,
    config: testCoreConfig({ clickhouseClustered: false }),
  });
  await deleteFromClickhouse(deps, [projectId]);
}

beforeAll(async () => {
  const { bootstrapTestDatabases } = await import(
    '../../../../../test/bootstrap-databases'
  );
  await bootstrapTestDatabases();
  for (const { name, isMaterializedView } of tables) {
    if (!isMaterializedView) {
      await ch.insert({
        table: name,
        values: [DELETED, KEPT].map((project_id) => ({
          project_id,
          ...ROW_VALUES[name],
        })),
        format: 'JSONEachRow',
      });
    }
  }
}, 60_000);

afterAll(async () => {
  await deleteProject(KEPT);
  await ch.close();
});

test(
  'deleting a project empties every table of it and leaves other projects alone',
  async () => {
    const allTables = tables.map((table) => table.name);
    expect(await tablesWithRows(DELETED)).toEqual(allTables);

    await deleteProject(DELETED);

    expect(await waitUntilDeleted(DELETED)).toEqual([]);
    expect(await tablesWithRows(KEPT)).toEqual(allTables);
  },
  MUTATION_TIMEOUT_MS * 2
);
