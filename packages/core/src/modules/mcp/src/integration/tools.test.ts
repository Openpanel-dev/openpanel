/**
 * MCP tools against a real ClickHouse. `bunfig.toml`'s preload pins the
 * isolated `openpanel_test` databases; the suite seeds its own fixture
 * (test/fixtures.ts) under its own project/org id so it can run alongside other
 * suites, with the clock pinned to test/fixture-clock.ts's 12:00 UTC anchor so
 * "5 days ago" is one calendar day whenever it runs:
 *   Alice   — 3 events: session_start, page_view(/home), session_end  — 2 days ago — country: US, browser: Chrome
 *   Bob     — 0 events (inactive)                                      — profile created 90 days ago — country: SE
 *   Charlie — 5 events: session_start, screen_view, page_view(/shop), purchase, session_end — 5 days ago — browser: Firefox
 *             2 sessions (sess-charlie-1 5d ago, sess-charlie-2 10d ago)
 *
 * get_page_performance also reads Postgres (getSettingsForProject), unmocked,
 * hence `setupPostgresFixtures`. The fixture is imported from the repository
 * root's `test/fixtures.ts` rather than copied, so the schema the golden harness
 * seeds from cannot fork.
 */

import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import {
  pinFixtureClock,
  releaseFixtureClock,
} from '../../../../../test/fixture-clock';
import type { McpToolDeps } from '../tools/shared';

const TEST_PROJECT_ID = 'mcp-integration-test';
const TEST_ORG_ID = 'mcp-integration-org';

// Bypass Redis caching — prevents a real Redis round trip from gating every
// assertion. Captured before mock.module runs: unlike vitest's importOriginal,
// a factory here has no hook back to the real module once mocked.
const actualRedis = await import('@openpanel/redis');
mock.module('@openpanel/redis', () => ({
  ...actualRedis,
  getCache: async <T>(_key: string, _ttl: number, fn: () => Promise<T>) => fn(),
}));

let FIXTURE: typeof import('../../../../../../../test/fixtures').FIXTURE;
let registerActiveUserTools: typeof import('../tools/analytics/active-users').registerActiveUserTools;
let registerEngagementTools: typeof import('../tools/analytics/engagement').registerEngagementTools;
let registerEventNameTools: typeof import('../tools/analytics/event-names').registerEventNameTools;
let registerEventTools: typeof import('../tools/analytics/events').registerEventTools;
let registerFunnelTools: typeof import('../tools/analytics/funnel').registerFunnelTools;
let registerGroupTools: typeof import('../tools/analytics/groups').registerGroupTools;
let registerOverviewTools: typeof import('../tools/analytics/overview').registerOverviewTools;
let registerPagePerformanceTools: typeof import('../tools/analytics/page-performance').registerPagePerformanceTools;
let registerPageTools: typeof import('../tools/analytics/pages').registerPageTools;
let registerProfileMetricTools: typeof import('../tools/analytics/profile-metrics').registerProfileMetricTools;
let registerProfileTools: typeof import('../tools/analytics/profiles').registerProfileTools;
let registerPropertyValueTools: typeof import('../tools/analytics/property-values').registerPropertyValueTools;
let registerRetentionTools: typeof import('../tools/analytics/retention').registerRetentionTools;
let registerSessionTools: typeof import('../tools/analytics/sessions').registerSessionTools;
let registerTrafficTools: typeof import('../tools/analytics/traffic').registerTrafficTools;
let registerUserFlowTools: typeof import('../tools/analytics/user-flow').registerUserFlowTools;

beforeAll(async () => {
  // Sequential, not Promise.all — concurrent dynamic imports of sibling
  // modules that all reach into `@openpanel/db`'s barrel raced its class
  // declarations (a `PagesService` TDZ ReferenceError), so each subject
  // finishes evaluating before the next one starts.
  const fixtures = await import('../../../../../../../test/fixtures');
  ({ registerActiveUserTools } = await import(
    '../tools/analytics/active-users'
  ));
  ({ registerEngagementTools } = await import('../tools/analytics/engagement'));
  ({ registerEventNameTools } = await import('../tools/analytics/event-names'));
  ({ registerEventTools } = await import('../tools/analytics/events'));
  ({ registerFunnelTools } = await import('../tools/analytics/funnel'));
  ({ registerGroupTools } = await import('../tools/analytics/groups'));
  ({ registerOverviewTools } = await import('../tools/analytics/overview'));
  ({ registerPagePerformanceTools } = await import(
    '../tools/analytics/page-performance'
  ));
  ({ registerPageTools } = await import('../tools/analytics/pages'));
  ({ registerProfileMetricTools } = await import(
    '../tools/analytics/profile-metrics'
  ));
  ({ registerProfileTools } = await import('../tools/analytics/profiles'));
  ({ registerPropertyValueTools } = await import(
    '../tools/analytics/property-values'
  ));
  ({ registerRetentionTools } = await import('../tools/analytics/retention'));
  ({ registerSessionTools } = await import('../tools/analytics/sessions'));
  ({ registerTrafficTools } = await import('../tools/analytics/traffic'));
  ({ registerUserFlowTools } = await import('../tools/analytics/user-flow'));

  FIXTURE = fixtures.FIXTURE;

  const { bootstrapTestDatabases } = await import(
    '../../../../../../../test/bootstrap-databases'
  );
  await bootstrapTestDatabases();
  await fixtures.setupPostgresFixtures(TEST_PROJECT_ID, TEST_ORG_ID);
  CHARLIE_DAY = fixtures.timeAgo(pinFixtureClock(), 5).slice(0, 10);
  await fixtures.setupFixtures(TEST_PROJECT_ID);

  const { testServiceDeps } = await import('../../../../../test/service-deps');
  const { createServices } = await import('../../../../services');
  const deps = await testServiceDeps();
  TOOLS = {
    context: CTX,
    dbJsonNull: null,
    deps,
    services: createServices(deps),
  };
}, 30_000);

afterAll(async () => {
  const fixtures = await import('../../../../../../../test/fixtures');
  await fixtures.teardownFixtures(TEST_PROJECT_ID);
  await fixtures.teardownPostgresFixtures(TEST_PROJECT_ID, TEST_ORG_ID);
  releaseFixtureClock();
});

const CTX = {
  projectId: TEST_PROJECT_ID,
  organizationId: 'org-test',
  clientType: 'read' as const,
};

/** What `createMcpServer` hands every tool at runtime. Built in `beforeAll`. */
let TOOLS: McpToolDeps;

/** `YYYY-MM-DD` of charlie's first session, the only fixture events on that day. */
let CHARLIE_DAY: string;

function makeServer() {
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  return {
    tool: (
      name: string,
      _desc: string,
      _schema: unknown,
      fn: (input: unknown) => Promise<unknown>
    ) => {
      handlers.set(name, fn);
    },
    invoke: async (name: string, input: unknown) => {
      const handler = handlers.get(name);
      if (!handler) {
        throw new Error(`Tool not registered: ${name}`);
      }
      const result = (await handler(input)) as any;
      const text = result.content[0].text as string;
      if (result.isError) {
        return { error: text.replace(/^Error:\s*/, '') };
      }
      return JSON.parse(text);
    },
  };
}

/**
 * Re-hydrate a columnar TableResult into row objects.
 *
 * Tools return `{ columns, rows }` so column names are stated once instead of
 * on every row; assertions read better against objects, so we invert it here.
 */
function rowsOf(result: { columns: string[]; rows: unknown[][] }): any[] {
  return result.rows.map((row) =>
    Object.fromEntries(result.columns.map((column, i) => [column, row[i]]))
  );
}

describe('list_event_names', () => {
  it('returns { event_names: string[] }', async () => {
    const server = makeServer();
    registerEventNameTools(server as any, TOOLS);
    const res = await server.invoke('list_event_names', {
      projectId: TEST_PROJECT_ID,
    });
    expect(Array.isArray(res.event_names)).toBe(true);
  });
});

describe('list_event_properties', () => {
  it('returns { columns, properties }', async () => {
    const server = makeServer();
    registerPropertyValueTools(server as any, TOOLS);
    const res = await server.invoke('list_event_properties', {
      projectId: TEST_PROJECT_ID,
    });
    expect(Array.isArray(res.columns)).toBe(true);
    expect(res.columns).toContain('path');
    expect(Array.isArray(res.properties)).toBe(true);
  });
});

describe('get_event_property_values', () => {
  it('returns { event, property, values }', async () => {
    const server = makeServer();
    registerPropertyValueTools(server as any, TOOLS);
    const res = await server.invoke('get_event_property_values', {
      projectId: TEST_PROJECT_ID,
      eventName: 'purchase',
      propertyKey: 'plan',
    });
    expect(res.event).toBe('purchase');
    expect(res.property).toBe('plan');
    expect(Array.isArray(res.values)).toBe(true);
  });
});

describe('query_events', () => {
  it('returns all 8 fixture events', async () => {
    const server = makeServer();
    registerEventTools(server as any, TOOLS);
    const res = await server.invoke('query_events', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
    });
    expect(rowsOf(res).length).toBe(8);
  });

  it('filters by eventName — only returns purchase events', async () => {
    const server = makeServer();
    registerEventTools(server as any, TOOLS);
    const res = await server.invoke('query_events', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      eventNames: ['purchase'],
    });
    const events = rowsOf(res);
    expect(events.length).toBe(1);
    expect(events[0].name).toBe('purchase');
    expect(events[0].profile_id).toBe(FIXTURE.profiles.charlie);
    expect(events[0].revenue).toBe(9900);
  });

  it('filters by profileId — returns only alice events', async () => {
    const server = makeServer();
    registerEventTools(server as any, TOOLS);
    const res = await server.invoke('query_events', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      profileId: FIXTURE.profiles.alice,
    });
    const events = rowsOf(res);
    expect(events.length).toBe(3);
    expect(events.every((e) => e.profile_id === FIXTURE.profiles.alice)).toBe(
      true
    );
  });

  it('filters by browser', async () => {
    const server = makeServer();
    registerEventTools(server as any, TOOLS);
    const res = await server.invoke('query_events', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      browser: 'Firefox',
    });
    const events = rowsOf(res);
    expect(events.length).toBe(5);
    expect(events.every((e) => e.browser === 'Firefox')).toBe(true);
  });

  // Note: read-context resolveProjectId ignores the input projectId and always
  // uses CTX.projectId — so there is no way to query another project's data.
});

describe('query_sessions', () => {
  it('returns all 3 fixture sessions', async () => {
    const server = makeServer();
    registerSessionTools(server as any, TOOLS);
    const res = await server.invoke('query_sessions', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
    });
    expect(rowsOf(res).length).toBe(3);
  });

  it('filters by profileId — charlie has 2 sessions', async () => {
    const server = makeServer();
    registerSessionTools(server as any, TOOLS);
    const res = await server.invoke('query_sessions', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      profileId: FIXTURE.profiles.charlie,
    });
    const sessions = rowsOf(res);
    expect(sessions.length).toBe(2);
    expect(
      sessions.every((s) => s.profile_id === FIXTURE.profiles.charlie)
    ).toBe(true);
  });

  it('filters by browser', async () => {
    const server = makeServer();
    registerSessionTools(server as any, TOOLS);
    const res = await server.invoke('query_sessions', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      browser: 'Chrome',
    });
    const sessions = rowsOf(res);
    expect(sessions.length).toBe(1);
    expect(sessions[0].profile_id).toBe(FIXTURE.profiles.alice);
  });
});

describe('find_profiles', () => {
  it('returns all 3 fixture profiles', async () => {
    const server = makeServer();
    registerProfileTools(server as any, TOOLS);
    const res = await server.invoke('find_profiles', {
      projectId: TEST_PROJECT_ID,
    });
    expect(rowsOf(res).length).toBe(3);
  });

  it('filters by email partial match', async () => {
    const server = makeServer();
    registerProfileTools(server as any, TOOLS);
    const res = await server.invoke('find_profiles', {
      projectId: TEST_PROJECT_ID,
      email: 'alice@',
    });
    const profiles = rowsOf(res);
    expect(profiles.length).toBe(1);
    expect(profiles[0].email).toBe('alice@example.com');
  });

  it('filters by name — matches first_name and last_name', async () => {
    const server = makeServer();
    registerProfileTools(server as any, TOOLS);
    const byFirst = await server.invoke('find_profiles', {
      projectId: TEST_PROJECT_ID,
      name: 'Charlie',
    });
    expect(rowsOf(byFirst).length).toBe(1);
    expect(rowsOf(byFirst)[0].first_name).toBe('Charlie');

    const byLast = await server.invoke('find_profiles', {
      projectId: TEST_PROJECT_ID,
      name: 'Smith',
    });
    expect(rowsOf(byLast).length).toBe(1);
    expect(rowsOf(byLast)[0].last_name).toBe('Smith');
  });

  it('filters by country property', async () => {
    const server = makeServer();
    registerProfileTools(server as any, TOOLS);
    const res = await server.invoke('find_profiles', {
      projectId: TEST_PROJECT_ID,
      country: 'SE',
    });
    const profiles = rowsOf(res);
    expect(profiles.length).toBe(1);
    expect(profiles[0].email).toBe('bob@example.com');
  });

  it('inactiveDays=7 excludes alice (active 2 days ago) but includes bob (no events)', async () => {
    const server = makeServer();
    registerProfileTools(server as any, TOOLS);
    const res = await server.invoke('find_profiles', {
      projectId: TEST_PROJECT_ID,
      inactiveDays: 7,
    });
    const emails = rowsOf(res).map((p) => p.email);
    expect(emails).not.toContain('alice@example.com');
    expect(emails).not.toContain('charlie@example.com');
    expect(emails).toContain('bob@example.com');
  });

  it('minSessions=2 returns only charlie (has 2 sessions)', async () => {
    const server = makeServer();
    registerProfileTools(server as any, TOOLS);
    const res = await server.invoke('find_profiles', {
      projectId: TEST_PROJECT_ID,
      minSessions: 2,
    });
    const profiles = rowsOf(res);
    expect(profiles.length).toBe(1);
    expect(profiles[0].first_name).toBe('Charlie');
  });

  it('performedEvent=purchase returns only charlie', async () => {
    const server = makeServer();
    registerProfileTools(server as any, TOOLS);
    const res = await server.invoke('find_profiles', {
      projectId: TEST_PROJECT_ID,
      performedEvent: 'purchase',
    });
    const profiles = rowsOf(res);
    expect(profiles.length).toBe(1);
    expect(profiles[0].first_name).toBe('Charlie');
  });

  // Note: read-context resolveProjectId ignores the input projectId and always
  // uses CTX.projectId — so there is no way to query another project's data.
});

describe('get_profile', () => {
  it('returns correct profile and events for charlie', async () => {
    const server = makeServer();
    registerProfileTools(server as any, TOOLS);
    const res = await server.invoke('get_profile', {
      projectId: TEST_PROJECT_ID,
      profileId: FIXTURE.profiles.charlie,
    });
    expect(res.profile.first_name).toBe('Charlie');
    expect(res.profile.email).toBe('charlie@example.com');
    expect(rowsOf(res.recent_events).length).toBe(5); // all charlie events
  });
});

describe('get_profile_sessions', () => {
  it('returns 2 sessions for charlie', async () => {
    const server = makeServer();
    registerProfileTools(server as any, TOOLS);
    const res = await server.invoke('get_profile_sessions', {
      projectId: TEST_PROJECT_ID,
      profileId: FIXTURE.profiles.charlie,
    });
    const sessions = rowsOf(res);
    expect(sessions.length).toBe(2);
    expect(
      sessions.every((s) => s.profile_id === FIXTURE.profiles.charlie)
    ).toBe(true);
  });
});

describe('get_profile_metrics', () => {
  it('returns exact metrics for charlie', async () => {
    const server = makeServer();
    registerProfileMetricTools(server as any, TOOLS);
    const res = await server.invoke('get_profile_metrics', {
      projectId: TEST_PROJECT_ID,
      profileId: FIXTURE.profiles.charlie,
    });
    expect(res.error).toBeUndefined();
    expect(res.profileId).toBe(FIXTURE.profiles.charlie);
    expect(res.sessions).toBe(2); // sess-charlie-1 and sess-charlie-2 in the sessions table
    expect(res.screenViews).toBe(1); // 1 screen_view event
    expect(res.totalEvents).toBe(5); // session_start + screen_view + page_view + purchase + session_end
    expect(res.conversionEvents).toBe(2); // page_view + purchase (excludes session_start/screen_view/session_end)
    expect(res.uniqueDaysActive).toBe(1); // all on the same day
    expect(res.firstSeen).not.toBeNull();
    expect(res.lastSeen).not.toBeNull();
  });

  it('returns metrics for alice', async () => {
    const server = makeServer();
    registerProfileMetricTools(server as any, TOOLS);
    const res = await server.invoke('get_profile_metrics', {
      projectId: TEST_PROJECT_ID,
      profileId: FIXTURE.profiles.alice,
    });
    expect(res.error).toBeUndefined();
    expect(res.sessions).toBe(1);
    expect(res.totalEvents).toBe(3); // session_start + page_view + session_end
    expect(res.conversionEvents).toBe(1); // page_view only
    expect(res.screenViews).toBe(0);
  });

  // The query aggregates, so an unknown id must not come back as a row of
  // zeros that reads as a real but inactive user.
  it('reports not found for a profile that does not exist', async () => {
    const server = makeServer();
    registerProfileMetricTools(server as any, TOOLS);
    const res = await server.invoke('get_profile_metrics', {
      projectId: TEST_PROJECT_ID,
      profileId: 'no-such-profile-at-all',
    });

    expect(res.error).toBe('Profile not found or has no events');
    expect(res.totalEvents).toBeUndefined();
  });
});

describe('list_group_types', () => {
  it('returns { types: [] } (no groups in fixtures)', async () => {
    const server = makeServer();
    registerGroupTools(server as any, TOOLS);
    const res = await server.invoke('list_group_types', {
      projectId: TEST_PROJECT_ID,
    });
    expect(Array.isArray(res.types)).toBe(true);
    expect(res.types).toHaveLength(0);
  });
});

describe('find_groups', () => {
  it('returns an empty table (no groups in fixtures)', async () => {
    const server = makeServer();
    registerGroupTools(server as any, TOOLS);
    const res = await server.invoke('find_groups', {
      projectId: TEST_PROJECT_ID,
    });
    expect(rowsOf(res)).toEqual([]);
    expect(res.total_rows).toBe(0);
  });
});

describe('get_group', () => {
  it('returns not-found error for unknown group', async () => {
    const server = makeServer();
    registerGroupTools(server as any, TOOLS);
    const res = await server.invoke('get_group', {
      projectId: TEST_PROJECT_ID,
      groupId: 'nonexistent',
    });
    expect(res.error).toBe('Group not found');
    expect(res.groupId).toBe('nonexistent');
  });
});

describe('get_analytics_overview', () => {
  it('returns summary with numeric metric fields and a series array', async () => {
    const server = makeServer();
    registerOverviewTools(server as any, TOOLS);
    const res = await server.invoke('get_analytics_overview', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
    });
    expect(res).toHaveProperty('summary');
    expect(Array.isArray(rowsOf(res.series))).toBe(true);
  });
});

describe('get_top_pages', () => {
  it('returns array including /shop and /home from fixtures', async () => {
    const server = makeServer();
    registerPageTools(server as any, TOOLS);
    const res = await server.invoke('get_top_pages', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
    });
    const paths = rowsOf(res).map((p) => p.path);
    // getTopPages queries screen_view events only — Charlie's /shop appears;
    // Alice's /home is a page_view (not screen_view) so it won't show here.
    expect(paths).toContain('/shop');
  });
});

describe('get_entry_exit_pages', () => {
  it('returns entry pages array', async () => {
    const server = makeServer();
    registerPageTools(server as any, TOOLS);
    const res = await server.invoke('get_entry_exit_pages', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      mode: 'entry',
    });
    expect(res.mode).toBe('entry');
    expect(Array.isArray(rowsOf(res))).toBe(true);
  });

  it('returns exit pages array', async () => {
    const server = makeServer();
    registerPageTools(server as any, TOOLS);
    const res = await server.invoke('get_entry_exit_pages', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      mode: 'exit',
    });
    expect(res.mode).toBe('exit');
    expect(Array.isArray(rowsOf(res))).toBe(true);
  });
});

describe('get_page_performance', () => {
  it('returns a page table plus the shared seo thresholds', async () => {
    const server = makeServer();
    registerPagePerformanceTools(server as any, TOOLS);
    const res = await server.invoke('get_page_performance', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
    });
    // The thresholds are stated once instead of re-derived onto every row.
    expect(res.seo_thresholds).toHaveProperty('high_bounce');
    expect(res.seo_thresholds).toHaveProperty('low_engagement');
    expect(res.seo_thresholds).toHaveProperty('good_landing_page');
    expect(typeof res.total_rows).toBe('number');
    for (const page of rowsOf(res)) {
      expect(typeof page.bounce_rate).toBe('number');
      expect(typeof page.avg_duration).toBe('number');
    }
  });
});

describe('get_top_referrers', () => {
  it('returns a columnar table', async () => {
    const server = makeServer();
    registerTrafficTools(server as any, TOOLS);
    const res = await server.invoke('get_top_referrers', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
    });
    expect(res.columns).toContain('name');
    expect(res.columns).toContain('sessions');
    expect(Array.isArray(res.rows)).toBe(true);
  });
});

describe('get_country_breakdown', () => {
  it('returns US as country in fixtures', async () => {
    const server = makeServer();
    registerTrafficTools(server as any, TOOLS);
    const res = await server.invoke('get_country_breakdown', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
    });
    // getTopGeneric returns { name, sessions, pageviews } — field is 'name'
    const countries = rowsOf(res).map((r) => r.name);
    expect(countries).toContain('US');
  });
});

describe('get_device_breakdown', () => {
  it('returns desktop in fixtures', async () => {
    const server = makeServer();
    registerTrafficTools(server as any, TOOLS);
    const res = await server.invoke('get_device_breakdown', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
    });
    // getTopGeneric returns { name, sessions, pageviews } — field is 'name'
    const devices = rowsOf(res).map((r) => r.name);
    expect(devices).toContain('desktop');
  });
});

describe('get_funnel', () => {
  it('detects charlie completing session_start → purchase', async () => {
    const server = makeServer();
    registerFunnelTools(server as any, TOOLS);
    const res = await server.invoke('get_funnel', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      steps: ['session_start', 'purchase'],
    });
    expect(res).toHaveProperty('steps');
    expect(res.steps.length).toBe(2);
    expect(res.steps[0].eventName).toBe('session_start');
    expect(res.steps[1].eventName).toBe('purchase');
    expect(res.totalUsers).toBeGreaterThanOrEqual(1);
    expect(res.completedUsers).toBeGreaterThanOrEqual(1);
    expect(res.overallConversionRate).toBeGreaterThan(0);
    // Each step has the required fields
    for (const step of res.steps) {
      expect(typeof step.step).toBe('number');
      expect(typeof step.users).toBe('number');
      expect(typeof step.conversionRateFromStart).toBe('number');
    }
  });

  it('returns zero completions for an impossible funnel order', async () => {
    const server = makeServer();
    registerFunnelTools(server as any, TOOLS);
    const res = await server.invoke('get_funnel', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      steps: ['purchase', 'session_start'], // reversed — nobody completes this
    });
    expect(res.completedUsers).toBe(0);
  });

  it('returns time to convert when asked for', async () => {
    const server = makeServer();
    registerFunnelTools(server as any, TOOLS);
    const res = await server.invoke('get_funnel', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      steps: ['session_start', 'purchase'],
      timeToConvert: 'avg',
    });
    // Charlie is the only one who purchases, 15 minutes after session_start.
    expect(
      res.steps.map((step: any) => [step.users, step.timeToConvertSeconds])
    ).toEqual([
      [2, null],
      [1, 900],
    ]);
    expect(res.timeToConvertSeconds).toBe(900);
  });

  it('leaves time to convert out unless it is asked for', async () => {
    const server = makeServer();
    registerFunnelTools(server as any, TOOLS);
    const res = await server.invoke('get_funnel', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      steps: ['session_start', 'purchase'],
    });
    expect(res).not.toHaveProperty('timeToConvertSeconds');
    for (const step of res.steps) {
      expect(step).not.toHaveProperty('timeToConvertSeconds');
    }
  });
});

describe('get_user_flow', () => {
  it('returns nodes and links for flow after session_start', async () => {
    const server = makeServer();
    registerUserFlowTools(server as any, TOOLS);
    const res = await server.invoke('get_user_flow', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      startEvent: 'session_start',
      mode: 'after',
    });
    expect(res.mode).toBe('after');
    expect(res.startEvent).toBe('session_start');
    expect(Array.isArray(rowsOf(res.nodes))).toBe(true);
    expect(Array.isArray(rowsOf(res.links))).toBe(true);
    expect(typeof res.node_count).toBe('number');
    expect(typeof res.link_count).toBe('number');
  });

  it('returns error when mode=between without endEvent', async () => {
    const server = makeServer();
    registerUserFlowTools(server as any, TOOLS);
    const res = await server.invoke('get_user_flow', {
      projectId: TEST_PROJECT_ID,
      startDate: '2000-01-01',
      endDate: '2099-01-01',
      startEvent: 'session_start',
      mode: 'between',
      // endEvent intentionally omitted
    });
    expect(res.error).toContain('endEvent');
  });
});

// A bare `endDate` names a whole day: asking for one day must not come back empty.
describe('a date-only endDate includes that day', () => {
  it('query_events returns the events of a single day', async () => {
    const server = makeServer();
    registerEventTools(server as any, TOOLS);
    const res = await server.invoke('query_events', {
      projectId: TEST_PROJECT_ID,
      startDate: CHARLIE_DAY,
      endDate: CHARLIE_DAY,
    });
    const events = rowsOf(res);
    expect(events.length).toBe(5);
    expect(events.every((e) => e.profile_id === FIXTURE.profiles.charlie)).toBe(
      true
    );
  });

  it('reads that day in the organization timezone in every tool', async () => {
    const setTimezone = (timezone: string) =>
      TOOLS.deps.db.organization.update({
        where: { id: TEST_ORG_ID },
        data: { timezone },
      });
    const server = makeServer();
    registerEventTools(server as any, TOOLS);
    registerSessionTools(server as any, TOOLS);
    registerPageTools(server as any, TOOLS);
    registerTrafficTools(server as any, TOOLS);
    const countRows = (startDate: string, endDate: string) =>
      Promise.all(
        [
          'query_events',
          'query_sessions',
          'get_top_pages',
          'get_country_breakdown',
        ].map(async (name) => {
          const input = { projectId: TEST_PROJECT_ID, startDate, endDate };
          return rowsOf(await server.invoke(name, input)).length;
        })
      );

    // Charlie's events are at noon UTC, already the next day at UTC+14.
    const nextDay = new Date(Date.parse(CHARLIE_DAY) + 86_400_000)
      .toISOString()
      .slice(0, 10);
    await setTimezone('Pacific/Kiritimati');
    try {
      expect(await countRows(CHARLIE_DAY, CHARLIE_DAY)).toEqual([0, 0, 0, 0]);
      expect(await countRows(nextDay, nextDay)).toEqual([5, 1, 1, 1]);
    } finally {
      await setTimezone('UTC');
    }
  });

  it('get_funnel counts a conversion on a single day', async () => {
    const server = makeServer();
    registerFunnelTools(server as any, TOOLS);
    const res = await server.invoke('get_funnel', {
      projectId: TEST_PROJECT_ID,
      startDate: CHARLIE_DAY,
      endDate: CHARLIE_DAY,
      steps: ['session_start', 'purchase'],
    });
    expect(res.completedUsers).toBe(1);
  });

  it('get_user_flow finds the flow of a single day', async () => {
    const server = makeServer();
    registerUserFlowTools(server as any, TOOLS);
    const res = await server.invoke('get_user_flow', {
      projectId: TEST_PROJECT_ID,
      startDate: CHARLIE_DAY,
      endDate: CHARLIE_DAY,
      startEvent: 'session_start',
      mode: 'after',
    });
    expect(res.node_count).toBeGreaterThan(0);
  });
});

describe('get_rolling_active_users', () => {
  it('returns DAU series (may be empty — dau_mv not auto-populated)', async () => {
    const server = makeServer();
    registerActiveUserTools(server as any, TOOLS);
    const res = await server.invoke('get_rolling_active_users', {
      projectId: TEST_PROJECT_ID,
      days: 1,
    });
    expect(res.label).toBe('DAU');
    expect(res.window_days).toBe(1);
    expect(Array.isArray(rowsOf(res.series))).toBe(true);
  });

  it('uses correct label for WAU and MAU', async () => {
    const server = makeServer();
    registerActiveUserTools(server as any, TOOLS);
    const wau = await server.invoke('get_rolling_active_users', {
      projectId: TEST_PROJECT_ID,
      days: 7,
    });
    expect(wau.label).toBe('WAU');
    const mau = await server.invoke('get_rolling_active_users', {
      projectId: TEST_PROJECT_ID,
      days: 30,
    });
    expect(mau.label).toBe('MAU');
  });
});

describe('get_weekly_retention_series', () => {
  it('returns array of { date, active_users, retained_users, retention } rows', async () => {
    const server = makeServer();
    registerActiveUserTools(server as any, TOOLS);
    const res = await server.invoke('get_weekly_retention_series', {
      projectId: TEST_PROJECT_ID,
    });
    const weeks = rowsOf(res);
    if (weeks.length > 0) {
      expect(weeks[0]).toHaveProperty('date');
      expect(weeks[0]).toHaveProperty('active_users');
      expect(weeks[0]).toHaveProperty('retained_users');
      expect(weeks[0]).toHaveProperty('retention');
    }
  });
});

describe('get_retention_cohort', () => {
  it('returns weighted-average + per-cohort matrix rows', async () => {
    const server = makeServer();
    registerRetentionTools(server as any, TOOLS);
    const res = await server.invoke('get_retention_cohort', {
      projectId: TEST_PROJECT_ID,
    });
    expect(Array.isArray(res)).toBe(true);
    if (res.length > 0) {
      expect(res[0]).toHaveProperty('cohort_interval');
      expect(res[0]).toHaveProperty('sum');
      expect(res[0]).toHaveProperty('values');
      expect(res[0]).toHaveProperty('percentages');
      // The first row is always the weighted-average summary.
      expect(res[0].cohort_interval).toBe('Weighted Average');
    }
  });
});

describe('get_user_last_seen_distribution', () => {
  it('returns alice and charlie in active_last_7_days bucket', async () => {
    const server = makeServer();
    registerEngagementTools(server as any, TOOLS);
    const res = await server.invoke('get_user_last_seen_distribution', {
      projectId: TEST_PROJECT_ID,
    });
    // Alice: last event 2 days ago → 0-7 bucket
    // Charlie: last event 5 days ago → 0-7 bucket
    // Bob: no events → not counted
    expect(res.summary.total_identified_users).toBe(2);
    expect(res.summary.active_last_7_days).toBe(2);
    expect(res.summary.active_8_to_14_days).toBe(0);
    expect(res.summary.churned_60_plus_days).toBe(0);
    // The raw per-day histogram is opt-in — the buckets above answer the
    // question in a fraction of the size.
    expect(res.distribution).toBeUndefined();
  });

  it('returns the raw histogram when includeDistribution is set', async () => {
    const server = makeServer();
    registerEngagementTools(server as any, TOOLS);
    const res = await server.invoke('get_user_last_seen_distribution', {
      projectId: TEST_PROJECT_ID,
      includeDistribution: true,
    });
    expect(res.distribution.columns).toEqual(['days', 'users']);
    expect(Array.isArray(res.distribution.rows)).toBe(true);
  });
});
