// A table with a `project_id` that is missing from PROJECT_TABLES keeps a
// deleted project's rows forever, and nothing else would notice.

import { describe, expect, it } from 'bun:test';
import { resolve } from 'node:path';
import { TABLE_NAMES } from './ch-tables';
import {
  MIGRATION_COPIES,
  PROJECT_TABLES,
  TABLES_WITHOUT_PROJECT_DATA,
} from './project-tables';

const SCHEMA_FILE = resolve(
  import.meta.dir,
  '../../../../test/clickhouse-schema.sql'
);
const CREATE_STATEMENT =
  /^CREATE (TABLE|MATERIALIZED VIEW) IF NOT EXISTS (\w+)\n([\s\S]*?)\nENGINE/gm;
const COLUMN = /^\s+`(\w+)` (\w+)/gm;

const schema = new Map(
  [...(await Bun.file(SCHEMA_FILE).text()).matchAll(CREATE_STATEMENT)].map(
    ([, kind, name = '', body = '']) => [
      name,
      {
        isMaterializedView: kind === 'MATERIALIZED VIEW',
        columns: new Map(
          [...body.matchAll(COLUMN)].map(([, column = '', type = '']) => [
            column,
            type,
          ])
        ),
      },
    ]
  )
);

const copies = new Set(MIGRATION_COPIES.map((table) => table.name));
const liveTables = PROJECT_TABLES.filter((table) => !copies.has(table.name));

describe('PROJECT_TABLES', () => {
  it('lists exactly the tables in the schema that have a project_id', () => {
    const withProjectId = [...schema]
      .filter(([, table]) => table.columns.has('project_id'))
      .map(([name]) => name);

    expect(liveTables.map((table) => table.name).sort()).toEqual(
      withProjectId.sort()
    );
  });

  it('accounts for every name in TABLE_NAMES', () => {
    expect(
      [
        ...liveTables.map((table) => table.name),
        ...Object.keys(TABLES_WITHOUT_PROJECT_DATA),
      ].sort()
    ).toEqual(Object.values(TABLE_NAMES).sort());
  });

  it('names the materialized views and person columns the schema has', () => {
    for (const { name, isMaterializedView, personColumns } of liveTables) {
      const { profileId, sessionId, profileIds } = personColumns;
      const table = schema.get(name);
      const isReadableId = (column: string) =>
        table?.columns.get(column) === 'String';

      expect(table?.isMaterializedView, name).toBe(isMaterializedView);
      for (const column of [profileId, sessionId]) {
        if (column) {
          expect(isReadableId(column), `${name}.${column}`).toBe(true);
        }
      }
      expect(table?.columns.has('sample_profiles'), name).toBe(
        profileIds === 'sample_profiles'
      );
      if (profileIds) {
        expect(table?.columns.get(profileIds), name).toBe('Array');
      }
      if (isReadableId('profile_id')) {
        expect(profileId, name).toBe('profile_id');
      }
      if (isReadableId('session_id')) {
        expect(sessionId, name).toBe('session_id');
      }
    }
  });
});
