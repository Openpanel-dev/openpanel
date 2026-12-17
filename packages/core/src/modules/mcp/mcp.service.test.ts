/**
 * Covers what `auth.test.ts` and `src/integration/tools.test.ts` do not: one
 * HTTP POST becoming a real MCP JSON-RPC exchange (auth, ephemeral server,
 * synthetic initialize handshake, dispatch, response), with no session surviving
 * between requests. The client lookup is a stub; everything from
 * `createMcpServer` down (SDK server, `InMemoryTransport`, handshake, tool
 * dispatch) runs for real.
 *
 * `mock.module` is used only for `@openpanel/redis`'s `getCache` and argon2
 * verification, restored in `afterAll` from a plain-object snapshot taken before
 * the first mock: restoring via the live `await import(...)` binding is a no-op
 * once mocked.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { capturingLogger } from '../../../test/rpc-fixtures';
import type { ServiceDeps, Services } from '../../services';

const actualRedis = await import('@openpanel/redis');
const realRedis = { ...actualRedis };
mock.module('@openpanel/redis', () => ({
  ...realRedis,
  getCache: async <T>(_key: string, _ttl: number, fn: () => Promise<T>) => fn(),
}));

const mockVerifyPassword = mock(async () => true);
const actualCrypto = await import('@openpanel/shared/server');
const realCrypto = { ...actualCrypto };
mock.module('@openpanel/shared/server', () => ({
  ...realCrypto,
  verifyPassword: mockVerifyPassword,
}));

afterAll(() => {
  mock.module('@openpanel/redis', () => realRedis);
  mock.module('@openpanel/shared/server', () => realCrypto);
});

let handleStatelessMcpRequest: typeof import('./mcp.service').handleStatelessMcpRequest;

beforeAll(async () => {
  ({ handleStatelessMcpRequest } = await import('./mcp.service'));
});

// Only `list_projects` (the tool this file dispatches through a real
// `tools/call`) touches Postgres — `db.project.findUnique` is the one method
// it needs.
const mockFindUnique = mock();
const mockGetClientByIdCached = mock();

// Real pino spawns a pino-pretty worker thread outside production, which
// intermittently fails to start under Bun.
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

const deps = {
  db: { project: { findUnique: mockFindUnique } },
  // The tool runtime is handed `Prisma.DbNull` off the scope; nothing in this
  // suite writes a Json column, so a marker is enough.
  prisma: { DbNull: 'DbNull', JsonNull: 'JsonNull' },
  logger: noopLogger,
} as unknown as ServiceDeps;

const services = {
  client: { getClientByIdCached: mockGetClientByIdCached },
} as unknown as Services;

const CLIENT_ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const CLIENT_SECRET = 'mysecret';
const VALID_TOKEN = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString(
  'base64'
);

const READ_CLIENT = {
  id: CLIENT_ID,
  type: 'read',
  secret: 'hashed-secret',
  projectId: 'proj-1',
  organizationId: 'org-1',
};

// Captured before any `spyOn` replaces it, so a recording spy can still
// deliver the message for real.
const realSend = InMemoryTransport.prototype.send;

function post(token: string | undefined, body: unknown) {
  return handleStatelessMcpRequest(deps, services, token, body);
}

beforeEach(() => {
  mockGetClientByIdCached.mockReset();
  mockGetClientByIdCached.mockResolvedValue(READ_CLIENT);
  mockVerifyPassword.mockReset();
  mockVerifyPassword.mockResolvedValue(true);
  mockFindUnique.mockReset();
});

describe('handleStatelessMcpRequest — auth', () => {
  it('401s a request with no token, without ever reaching the MCP server', async () => {
    const res = await post(undefined, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });

    expect(res).toEqual({
      status: 401,
      body: { error: 'Missing authentication token' },
    });
    expect(mockGetClientByIdCached).not.toHaveBeenCalled();
  });

  it('401s a request with a wrong secret', async () => {
    mockVerifyPassword.mockResolvedValue(false);

    const res = await post(VALID_TOKEN, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });

    expect(res.status).toBe(401);
  });
});

describe('handleStatelessMcpRequest — protocol', () => {
  const INVALID_BODIES: [string, unknown][] = [
    ['id without method', { jsonrpc: '2.0', id: 9 }],
    ['a response message', { jsonrpc: '2.0', id: 9, result: {} }],
    ['missing jsonrpc', { id: 9, method: 'ping' }],
    ['null id', { jsonrpc: '2.0', id: null, method: 'ping' }],
    ['non-string method', { jsonrpc: '2.0', id: 9, method: 5 }],
    ['jsonrpc 1.0', { jsonrpc: '1.0', id: 9, method: 'ping' }],
  ];

  for (const [label, body] of INVALID_BODIES) {
    it(`400s ${label} with -32600 instead of hanging`, async () => {
      const res = await Promise.race([
        post(VALID_TOKEN, body),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('request hung')), 2000)
        ),
      ]);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        jsonrpc: '2.0',
        error: { code: -32_600 },
      });
    });
  }

  it('echoes a legal id on an invalid request and nulls an illegal one', async () => {
    const legal = await post(VALID_TOKEN, { jsonrpc: '2.0', id: 9 });
    expect(legal.body).toMatchObject({ id: 9 });
    const illegal = await post(VALID_TOKEN, { jsonrpc: '2.0', id: { a: 1 } });
    expect(illegal.body).toMatchObject({ id: null });
  });

  for (const [label, body] of [
    ['an empty string', ''],
    ['a string', 'hello'],
    ['null', null],
    ['an array', [1, 2]],
  ] as [string, unknown][]) {
    it(`400s ${label} body instead of throwing`, async () => {
      const res = await post(VALID_TOKEN, body);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: -32_600 } });
    });
  }

  it('202s a notification and never runs it through the MCP server', async () => {
    const res = await post(VALID_TOKEN, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });

    // Authenticated (stub hit) but no `id` — dispatch never happens.
    expect(res).toEqual({ status: 202, body: null });
    expect(mockGetClientByIdCached).toHaveBeenCalledTimes(1);
  });

  it('completes a real initialize handshake sent as the request itself', async () => {
    const res = await post(VALID_TOKEN, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '0' },
      },
    });

    expect(res.status).toBe(200);
    const body = res.body as {
      jsonrpc: string;
      id: number;
      result: { serverInfo: { name: string; version: string } };
    };
    expect(body.jsonrpc).toBe('2.0');
    expect(body.id).toBe(1);
    expect(body.result.serverInfo).toEqual({
      name: 'OpenPanel',
      version: '1.0.0',
    });
  });

  it('dispatches tools/list via the synthetic handshake when no prior initialize was sent', async () => {
    const res = await post(VALID_TOKEN, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });

    expect(res.status).toBe(200);
    const body = res.body as { result: { tools: { name: string }[] } };
    const names = body.result.tools.map((tool) => tool.name);
    expect(names).toContain('list_projects');
    // Every analytics/gsc/dashboard tool module registered — a stand-in for
    // "the whole real tool tree wired up", not tied to an exact count.
    expect(names.length).toBeGreaterThan(20);
  });

  it('dispatches a real tools/call end-to-end — JSON-RPC in, real tool handler out', async () => {
    mockFindUnique.mockResolvedValue({
      id: 'proj-1',
      name: 'My Project',
      organizationId: 'org-1',
      eventsCount: 42,
      domain: null,
      types: [],
    });

    const res = await post(VALID_TOKEN, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_projects', arguments: {} },
    });

    expect(res.status).toBe(200);
    const body = res.body as {
      result: { content: [{ type: 'text'; text: string }] };
    };
    expect(JSON.parse(body.result.content[0]!.text)).toEqual({
      clientType: 'read',
      projects: [
        {
          id: 'proj-1',
          name: 'My Project',
          organizationId: 'org-1',
          eventsCount: 42,
          domain: null,
          types: [],
        },
      ],
    });
    expect(mockFindUnique).toHaveBeenCalledWith({
      where: { id: 'proj-1' },
      select: expect.any(Object),
    });
  });

  it('closes the ephemeral server — and with it the transport pair it opened', async () => {
    // `spyOn` calls through, so the close still really happens.
    const closeSpy = spyOn(McpServer.prototype, 'close');
    try {
      const res = await post(VALID_TOKEN, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/list',
      });

      expect(res.status).toBe(200);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      closeSpy.mockRestore();
    }
  });

  it('closes the ephemeral server even when the transport throws', async () => {
    const closeSpy = spyOn(McpServer.prototype, 'close');
    const sendSpy = spyOn(InMemoryTransport.prototype, 'send');
    sendSpy.mockImplementation(() => {
      throw new Error('transport exploded');
    });

    try {
      await expect(
        post(VALID_TOKEN, { jsonrpc: '2.0', id: 7, method: 'tools/list' })
      ).rejects.toThrow('transport exploded');
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      sendSpy.mockRestore();
      closeSpy.mockRestore();
    }
  });

  it('pins the synthetic handshake: protocol version, proxy client info, order', async () => {
    const sent: JSONRPCMessage[] = [];
    const sendSpy = spyOn(InMemoryTransport.prototype, 'send');
    sendSpy.mockImplementation(function sendAndRecord(
      this: InMemoryTransport,
      message: JSONRPCMessage
    ) {
      sent.push(message);
      return realSend.call(this, message);
    });

    try {
      const res = await post(VALID_TOKEN, {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/list',
      });
      expect(res.status).toBe(200);
    } finally {
      sendSpy.mockRestore();
    }

    // Client-side traffic only; the server's replies come back via onmessage.
    const fromClient = sent.filter(
      (message) => 'method' in message && message.method !== undefined
    );
    expect(fromClient.slice(0, 3)).toEqual([
      {
        jsonrpc: '2.0',
        id: '__mcp_init__',
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'mcp-proxy', version: '0' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 9, method: 'tools/list' },
    ] as JSONRPCMessage[]);
  });

  it('re-authenticates from scratch on every call — no session survives between requests', async () => {
    const first = await post(VALID_TOKEN, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/list',
    });
    const second = await post(VALID_TOKEN, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/list',
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(mockGetClientByIdCached).toHaveBeenCalledTimes(2);
  });
});

describe('handleStatelessMcpRequest — logging', () => {
  it('logs the tool name of a call, never its arguments', async () => {
    const logger = capturingLogger();
    mockFindUnique.mockResolvedValue(null);

    await handleStatelessMcpRequest(
      { ...deps, logger } as ServiceDeps,
      services,
      VALID_TOKEN,
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'list_projects',
          arguments: { filter: 'SENTINEL_TOOL_ARGUMENT' },
        },
      }
    );

    const toolCall = logger.lines.find(
      (line) => line.message === 'MCP tool call'
    );
    expect(toolCall?.payload).toMatchObject({ tool: 'list_projects' });
    expect(JSON.stringify(logger.lines)).not.toContain(
      'SENTINEL_TOOL_ARGUMENT'
    );
  });
});
