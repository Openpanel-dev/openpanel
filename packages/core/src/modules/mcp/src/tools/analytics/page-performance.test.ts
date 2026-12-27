import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from 'bun:test';
import type { ServiceDeps } from '../../../../../services';
import type { McpToolDeps } from '../shared';

const mockGetTopPages = mock();
const mockGetSettingsForProject = mock(() =>
  Promise.resolve({ timezone: 'UTC' })
);

// `getTopPages` is a plain stub on the `services` graph; only the two sibling
// module functions driven here are mocked, at the specifier the source imports
// resolve to, and restored in `afterAll` from a plain-object snapshot taken
// BEFORE the first `mock.module` (restoring via the live `await import(...)`
// binding is a no-op once mocked).
const actualOrganizationService = await import(
  '../../../../organization/organization.service'
);
const realOrganizationService = { ...actualOrganizationService };
mock.module('../../../../organization/organization.service', () => ({
  ...realOrganizationService,
  getSettingsForProject: mockGetSettingsForProject,
}));

const actualProjectService = await import(
  '../../../../project/project.service'
);
const realProjectService = { ...actualProjectService };
mock.module('../../../../project/project.service', () => ({
  ...realProjectService,
  resolveClientProjectId: mock(
    (_deps: unknown, { clientProjectId }: { clientProjectId: string }) =>
      Promise.resolve(clientProjectId)
  ),
}));

afterAll(() => {
  mock.module(
    '../../../../organization/organization.service',
    () => realOrganizationService
  );
  mock.module('../../../../project/project.service', () => realProjectService);
});

let registerPagePerformanceTools: typeof import('./page-performance').registerPagePerformanceTools;

beforeAll(async () => {
  ({ registerPagePerformanceTools } = await import('./page-performance'));
});

function makeServer() {
  let handler: ((input: unknown) => Promise<unknown>) | null = null;
  return {
    tool: (
      _name: string,
      _desc: string,
      _schema: unknown,
      fn: (input: unknown) => Promise<unknown>
    ) => {
      handler = fn;
    },
    invoke: (input: unknown) => {
      if (!handler) {
        throw new Error('tool not registered');
      }
      return handler(input);
    },
  };
}

const noopLogger = {
  fatal: () => {
    // no-op
  },
  error: () => {
    // no-op
  },
  warn: () => {
    // no-op
  },
  info: () => {
    // no-op
  },
  debug: () => {
    // no-op
  },
  trace: () => {
    // no-op
  },
  child: () => noopLogger,
};

const READ_CTX = {
  projectId: 'proj-1',
  organizationId: 'org-1',
  clientType: 'read' as const,
};

/** What `createMcpServer` hands every tool at runtime. */
const TOOLS: McpToolDeps = {
  context: READ_CTX,
  dbJsonNull: null,
  deps: { logger: noopLogger } as unknown as ServiceDeps,
  services: {
    pages: { getTopPages: mockGetTopPages },
  } as unknown as McpToolDeps['services'],
};

/** Re-hydrate the columnar table the tool returns into row objects. */
function rowsOf(result: { columns: string[]; rows: unknown[][] }): any[] {
  return result.rows.map((row) =>
    Object.fromEntries(result.columns.map((column, i) => [column, row[i]]))
  );
}

function makePage(overrides: Record<string, unknown> = {}) {
  return {
    path: '/page',
    title: 'Page',
    sessions: 100,
    pageviews: 200,
    bounce_rate: 50,
    avg_duration: 2,
    ...overrides,
  };
}

beforeEach(() => {
  mockGetTopPages.mockReset();
  mockGetSettingsForProject.mockReset();
  mockGetSettingsForProject.mockResolvedValue({ timezone: 'UTC' });
});

describe('get_page_performance — seo thresholds', () => {
  it('states the classification rules once instead of per row', async () => {
    mockGetTopPages.mockResolvedValue([makePage({ bounce_rate: 80 })]);

    const server = makeServer() as any;
    registerPagePerformanceTools(server, TOOLS);
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
    })) as any;
    const content = JSON.parse(result.content[0].text);

    expect(content.seo_thresholds).toEqual({
      high_bounce: 'bounce_rate > 70',
      low_engagement: 'avg_duration < 1 (minutes)',
      good_landing_page: 'bounce_rate < 40 AND avg_duration > 2',
    });
  });

  it('returns the raw inputs the thresholds are applied to', async () => {
    mockGetTopPages.mockResolvedValue([
      makePage({ bounce_rate: 80, avg_duration: 0.5 }),
    ]);

    const server = makeServer() as any;
    registerPagePerformanceTools(server, TOOLS);
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
    })) as any;
    const content = JSON.parse(result.content[0].text);

    // The booleans were pure functions of these two columns, so the columns
    // are all the reader needs.
    expect(rowsOf(content)[0]).toMatchObject({
      bounce_rate: 80,
      avg_duration: 0.5,
    });
  });
});

describe('get_page_performance — sorting', () => {
  const pages = [
    makePage({ path: '/a', bounce_rate: 20, sessions: 10 }),
    makePage({ path: '/b', bounce_rate: 80, sessions: 50 }),
    makePage({ path: '/c', bounce_rate: 50, sessions: 30 }),
  ];

  it('keeps metrics with their origin when hosts share a path and title', async () => {
    const blog = makePage({
      origin: 'https://blog.example.com',
      sessions: 10,
      pageviews: 15,
      bounce_rate: 80,
      avg_duration: 0.5,
    });
    const docs = makePage({ origin: 'https://docs.example.com' });
    mockGetTopPages.mockResolvedValue([blog, docs]);

    const server = makeServer() as any;
    registerPagePerformanceTools(server, TOOLS);
    const result = await server.invoke({ projectId: READ_CTX.projectId });

    expect(mockGetTopPages).toHaveBeenCalledTimes(1);
    expect(rowsOf(JSON.parse(result.content[0].text))).toEqual([docs, blog]);
  });

  it('sorts by sessions descending by default', async () => {
    mockGetTopPages.mockResolvedValue([...pages]);

    const server = makeServer() as any;
    registerPagePerformanceTools(server, TOOLS);
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
    })) as any;
    const content = JSON.parse(result.content[0].text);
    const paths = rowsOf(content).map((p) => p.path);

    expect(paths).toEqual(['/b', '/c', '/a']);
  });

  it('sorts by bounce_rate descending', async () => {
    mockGetTopPages.mockResolvedValue([...pages]);

    const server = makeServer() as any;
    registerPagePerformanceTools(server, TOOLS);
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
      sortBy: 'bounce_rate',
      sortOrder: 'desc',
    })) as any;
    const content = JSON.parse(result.content[0].text);
    const paths = rowsOf(content).map((p) => p.path);

    expect(paths).toEqual(['/b', '/c', '/a']);
  });

  it('sorts by bounce_rate ascending', async () => {
    mockGetTopPages.mockResolvedValue([...pages]);

    const server = makeServer() as any;
    registerPagePerformanceTools(server, TOOLS);
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
      sortBy: 'bounce_rate',
      sortOrder: 'asc',
    })) as any;
    const content = JSON.parse(result.content[0].text);
    const paths = rowsOf(content).map((p) => p.path);

    expect(paths).toEqual(['/a', '/c', '/b']);
  });

  it('respects limit', async () => {
    mockGetTopPages.mockResolvedValue([...pages]);

    const server = makeServer() as any;
    registerPagePerformanceTools(server, TOOLS);
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
      limit: 2,
    })) as any;
    const content = JSON.parse(result.content[0].text);

    // 2 kept rows plus the "(other)" rollup for the third.
    expect(content.rows).toHaveLength(3);
    expect(content.total_rows).toBe(3);
    expect(content.rows[2][0]).toBe('(other: 1 pages)');
  });
});

describe('get_page_performance — metadata', () => {
  it('reports the true total and rolls the tail up so sessions reconcile', async () => {
    const manyPages = Array.from({ length: 10 }, (_, i) =>
      makePage({ path: `/page-${i}` })
    );
    mockGetTopPages.mockResolvedValue(manyPages);

    const server = makeServer() as any;
    registerPagePerformanceTools(server, TOOLS);
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
      limit: 5,
    })) as any;
    const content = JSON.parse(result.content[0].text);

    expect(content.total_rows).toBe(10);
    // 5 kept rows plus the rollup.
    expect(content.rows).toHaveLength(6);
    const totalSessions = content.rows.reduce(
      (acc: number, row: unknown[]) => acc + (row[2] as number),
      0
    );
    expect(totalSessions).toBe(10 * 100);
  });

  it('returns empty pages array when no data', async () => {
    mockGetTopPages.mockResolvedValue([]);

    const server = makeServer() as any;
    registerPagePerformanceTools(server, TOOLS);
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
    })) as any;
    const content = JSON.parse(result.content[0].text);

    expect(content.rows).toEqual([]);
    expect(content.total_rows).toBe(0);
  });
});
