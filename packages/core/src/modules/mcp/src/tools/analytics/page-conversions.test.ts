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

const mockGetPageConversionsCore = mock();

// Mocked at the specifier the source imports resolve to: a whole-barrel
// replacement would drop every other export those modules carry for any other
// file sharing this process. Restored in `afterAll` from a plain-object snapshot
// taken BEFORE the first `mock.module`, since restoring via the live
// `await import(...)` binding is a no-op once mocked.
const actualPagesService = await import('../../../../overview/pages.service');
const realPagesService = { ...actualPagesService };
mock.module('../../../../overview/pages.service', () => ({
  ...realPagesService,
  getPageConversionsCore: mockGetPageConversionsCore,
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
  mock.module('../../../../overview/pages.service', () => realPagesService);
  mock.module('../../../../project/project.service', () => realProjectService);
});

let registerPageConversionTools: typeof import('./page-conversions').registerPageConversionTools;

beforeAll(async () => {
  ({ registerPageConversionTools } = await import('./page-conversions'));
});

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

const READ_CTX = {
  projectId: 'proj-1',
  organizationId: 'org-1',
  clientType: 'read' as const,
};

/** What `createMcpServer` hands every tool at runtime. */
const TOOLS: McpToolDeps = {
  context: READ_CTX,
  dbJsonNull: null,
  deps: {
    logger: noopLogger,
    db: {
      project: {
        findUniqueOrThrow: async () => ({
          organization: { id: 'org-1', timezone: 'Pacific/Honolulu' },
        }),
      },
    },
  } as unknown as ServiceDeps,
  services: {} as McpToolDeps['services'],
};

/** Re-hydrate the columnar table the tool returns into row objects. */
function rowsOf(result: { columns: string[]; rows: unknown[][] }): any[] {
  return result.rows.map((row) =>
    Object.fromEntries(result.columns.map((column, i) => [column, row[i]]))
  );
}

function makePage(overrides: Record<string, unknown> = {}) {
  return {
    path: '/pricing',
    origin: 'https://example.com',
    unique_converters: 10,
    total_visitors: 200,
    conversion_rate: 5.0,
    ...overrides,
  };
}

beforeEach(() => {
  mockGetPageConversionsCore.mockReset();
});

describe('get_page_conversions — output structure', () => {
  it('returns pages with all required fields', async () => {
    mockGetPageConversionsCore.mockResolvedValue([makePage()]);

    const server = makeServer() as any;
    registerPageConversionTools(server, TOOLS);
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
      conversionEvent: 'sign_up',
    })) as any;
    const content = JSON.parse(result.content[0].text);

    expect(rowsOf(content)[0]).toMatchObject({
      path: '/pricing',
      origin: 'https://example.com',
      unique_converters: 10,
      total_visitors: 200,
      conversion_rate: 5.0,
    });
  });

  it('includes metadata fields in response', async () => {
    mockGetPageConversionsCore.mockResolvedValue([makePage()]);

    const server = makeServer() as any;
    registerPageConversionTools(server, TOOLS);
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
      conversionEvent: 'purchase',
    })) as any;
    const content = JSON.parse(result.content[0].text);

    expect(content.conversion_event).toBe('purchase');
    expect(content.window_hours).toBe(24);
    expect(content.total_rows).toBe(1);
  });

  it('returns empty pages array when no conversions found', async () => {
    mockGetPageConversionsCore.mockResolvedValue([]);

    const server = makeServer() as any;
    registerPageConversionTools(server, TOOLS);
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
      conversionEvent: 'sign_up',
    })) as any;
    const content = JSON.parse(result.content[0].text);

    expect(content.rows).toEqual([]);
    expect(content.total_rows).toBe(0);
  });
});

describe('get_page_conversions — arguments forwarding', () => {
  it('passes a day of the organization timezone as UTC bounds', async () => {
    mockGetPageConversionsCore.mockResolvedValue([]);
    const server = makeServer();
    registerPageConversionTools(server as any, TOOLS);

    await server.invoke({
      conversionEvent: 'purchase',
      startDate: '2026-11-30',
      endDate: '2026-11-30',
    });

    expect(mockGetPageConversionsCore).toHaveBeenCalledWith(
      TOOLS.deps,
      expect.objectContaining({
        startDate: '2026-11-30 10:00:00',
        endDate: '2026-12-01 09:59:59',
      })
    );
  });

  it('passes conversionEvent to core function', async () => {
    mockGetPageConversionsCore.mockResolvedValue([]);

    const server = makeServer() as any;
    registerPageConversionTools(server, TOOLS);
    await server.invoke({
      projectId: READ_CTX.projectId,
      conversionEvent: 'trial_started',
    });

    expect(mockGetPageConversionsCore).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ conversionEvent: 'trial_started' })
    );
  });

  it('defaults windowHours to 24 when not provided', async () => {
    mockGetPageConversionsCore.mockResolvedValue([]);

    const server = makeServer() as any;
    registerPageConversionTools(server, TOOLS);
    await server.invoke({
      projectId: READ_CTX.projectId,
      conversionEvent: 'sign_up',
    });

    expect(mockGetPageConversionsCore).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ windowHours: 24 })
    );
  });

  it('passes custom windowHours through', async () => {
    mockGetPageConversionsCore.mockResolvedValue([]);

    const server = makeServer() as any;
    registerPageConversionTools(server, TOOLS);
    await server.invoke({
      projectId: READ_CTX.projectId,
      conversionEvent: 'sign_up',
      windowHours: 168,
    });

    expect(mockGetPageConversionsCore).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ windowHours: 168 })
    );
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
      conversionEvent: 'sign_up',
      windowHours: 168,
    })) as any;
    const content = JSON.parse(result.content[0].text);
    expect(content.window_hours).toBe(168);
  });

  it('defaults limit to 25, fetching one extra row to detect a tail', async () => {
    mockGetPageConversionsCore.mockResolvedValue([]);

    const server = makeServer() as any;
    registerPageConversionTools(server, TOOLS);
    await server.invoke({
      projectId: READ_CTX.projectId,
      conversionEvent: 'sign_up',
    });

    expect(mockGetPageConversionsCore).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ limit: 26 })
    );
  });

  it('passes projectId from context when not specified', async () => {
    mockGetPageConversionsCore.mockResolvedValue([]);

    const server = makeServer() as any;
    registerPageConversionTools(server, TOOLS);
    await server.invoke({
      projectId: READ_CTX.projectId,
      conversionEvent: 'sign_up',
    });

    expect(mockGetPageConversionsCore).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ projectId: 'proj-1' })
    );
  });
});

describe('get_page_conversions — total_pages count', () => {
  it('reflects the number of pages returned by core', async () => {
    const pages = Array.from({ length: 7 }, (_, i) =>
      makePage({ path: `/page-${i}`, unique_converters: 10 - i })
    );
    mockGetPageConversionsCore.mockResolvedValue(pages);

    const server = makeServer() as any;
    registerPageConversionTools(server, TOOLS);
    const result = (await server.invoke({
      projectId: READ_CTX.projectId,
      conversionEvent: 'sign_up',
    })) as any;
    const content = JSON.parse(result.content[0].text);

    expect(content.total_rows).toBe(7);
    expect(rowsOf(content)).toHaveLength(7);
  });
});
