// The group member queries no longer read `profiles FINAL`: membership is
// decided on the newest version of `groups`. Runs against profiles with
// several unmerged versions (test/profile-versions).

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { type SqlFragment, sql } from '@openpanel/db/src/clickhouse/sql';
import {
  setupProfileVersions,
  teardownProfileVersions,
  VERSIONED,
} from '../../../../../../test/profile-versions';
import { expectSameRows, fetchRows } from '../../../../test/clickhouse-rows';
import { GROUP_MEMBER_SORT_COLUMNS } from '../group.constants';
import {
  groupMemberGrowthQuery,
  groupMemberProfilesQuery,
  groupUniqueProfilesQuery,
} from './sql';

const PROJECT_ID = 'group-profile-versions';
const { g1, g2 } = VERSIONED.groups;

let ch: typeof import('@openpanel/db/src/clickhouse/client').ch;

beforeAll(async () => {
  ({ ch } = await import('@openpanel/db/src/clickhouse/client'));
  const { bootstrapTestDatabases } = await import(
    '../../../../../../test/bootstrap-databases'
  );
  await bootstrapTestDatabases();
  await setupProfileVersions(PROJECT_ID);
}, 30_000);

afterAll(() => teardownProfileVersions(PROJECT_ID));

const parsed = async (fragment: Parameters<typeof fetchRows>[1]) =>
  (await fetchRows(ch, fragment)).map((row) => JSON.parse(row));

/** Ids in the order ClickHouse returned them; `fetchRows` sorts its rows. */
async function orderedIds(fragment: SqlFragment): Promise<string[]> {
  const { query, query_params } = fragment.toStatement();
  const result = await ch.query({
    query,
    query_params,
    format: 'JSONEachRow',
  });
  return (await result.json<{ id: string }>()).map((row) => row.id);
}

describe('group members', () => {
  it('counts profiles whose newest version is in the group, like FINAL did', async () => {
    for (const [groupId, expected] of [
      [g1, 2],
      [g2, 2],
      ['pv-no-such-group', 0],
    ] as const) {
      const reference = sql`SELECT count() AS uniqueProfiles FROM profiles FINAL WHERE project_id = ${sql.string(PROJECT_ID)} AND has(groups, ${sql.string(groupId)})`;
      const [row] = await expectSameRows(
        ch,
        reference,
        groupUniqueProfilesQuery({ projectId: PROJECT_ID, groupId }),
        1
      );
      expect(Number(JSON.parse(row as string).uniqueProfiles)).toBe(expected);
    }
  });

  it('pages the member ids with the total, and searches the newest version', async () => {
    const page = (search?: string) =>
      groupMemberProfilesQuery({
        projectId: PROJECT_ID,
        groupId: g1,
        take: 10,
        offset: 0,
        search,
      });
    const reference = sql`SELECT id, count() OVER () AS total_count FROM profiles FINAL WHERE project_id = ${sql.string(PROJECT_ID)} AND has(groups, ${sql.string(g1)}) ORDER BY created_at DESC LIMIT 10 OFFSET 0`;
    const members = await expectSameRows(ch, reference, page(), 2);
    expect(members.map((row) => JSON.parse(row).id).sort()).toEqual(
      [VERSIONED.multi, VERSIONED.staleMatch].sort()
    );
    expect(Number(JSON.parse(members[0] as string).total_count)).toBe(2);
    expect((await parsed(page('sam'))).map((row) => row.id)).toEqual([
      VERSIONED.staleMatch,
    ]);
    expect((await parsed(page('Old'))).map((row) => row.id)).toEqual([]);
  });

  it('sorts by the first and last seen of the newest version, like FINAL would', async () => {
    const rawColumn = {
      createdAt: sql`created_at`,
      lastSeenAt: sql`last_seen_at`,
    };
    for (const [sortBy, sortOrder, expected] of [
      ['createdAt', 'asc', [VERSIONED.multi, VERSIONED.staleMatch]],
      ['createdAt', 'desc', [VERSIONED.staleMatch, VERSIONED.multi]],
      ['lastSeenAt', 'asc', [VERSIONED.staleMatch, VERSIONED.multi]],
      ['lastSeenAt', 'desc', [VERSIONED.multi, VERSIONED.staleMatch]],
    ] as const) {
      const direction = sortOrder === 'asc' ? sql`ASC` : sql`DESC`;
      const reference = sql`SELECT id FROM profiles FINAL WHERE project_id = ${sql.string(PROJECT_ID)} AND has(groups, ${sql.string(g1)}) ORDER BY ${rawColumn[sortBy]} ${direction}, id`;
      const ids = await orderedIds(
        groupMemberProfilesQuery({
          projectId: PROJECT_ID,
          groupId: g1,
          take: 10,
          offset: 0,
          sortBy,
          sortOrder,
        })
      );
      expect(ids).toEqual([...expected]);
      expect(ids).toEqual(await orderedIds(reference));
    }
  });

  it('pages members that share a timestamp without repeating or skipping one', async () => {
    const tiedIds = Array.from({ length: 7 }, (_, i) => `pv-tied-${i}`);
    const tiedGroup = 'pv-group-tied';
    const seenAt = '2026-01-01 00:00:00.000';
    await ch.insert({
      table: 'profiles',
      values: tiedIds.map((id) => ({
        id,
        project_id: PROJECT_ID,
        is_external: true,
        first_name: '',
        last_name: '',
        email: '',
        avatar: '',
        properties: {},
        groups: [tiedGroup],
        created_at: seenAt,
        last_seen_at: seenAt,
      })),
      format: 'JSONEachRow',
    });
    const take = 2;
    for (const sortBy of GROUP_MEMBER_SORT_COLUMNS) {
      const paged: string[] = [];
      for (let offset = 0; offset < tiedIds.length; offset += take) {
        const ids = await orderedIds(
          groupMemberProfilesQuery({
            projectId: PROJECT_ID,
            groupId: tiedGroup,
            take,
            offset,
            sortBy,
            sortOrder: 'desc',
          })
        );
        paged.push(...ids);
      }
      expect(paged).toEqual(tiedIds);
    }
  });

  it('member growth counts first-seen days of the newest version, like FINAL did', async () => {
    const reference = sql`SELECT toDate(toStartOfDay(created_at)) AS date, count() AS count FROM profiles FINAL WHERE project_id = ${sql.string(PROJECT_ID)} AND has(groups, ${sql.string(g2)}) AND created_at >= now() - INTERVAL 30 DAY GROUP BY date ORDER BY date ASC WITH FILL FROM toDate(now() - INTERVAL 29 DAY) TO toDate(now() + INTERVAL 1 DAY) STEP 1`;
    const rows = await expectSameRows(
      ch,
      reference,
      groupMemberGrowthQuery({ projectId: PROJECT_ID, groupId: g2 }),
      30
    );
    const counted = rows
      .map((row) => JSON.parse(row))
      .filter((row) => Number(row.count) > 0);
    expect(counted).toHaveLength(1);
    expect(Number(counted[0].count)).toBe(1);
  });
});
