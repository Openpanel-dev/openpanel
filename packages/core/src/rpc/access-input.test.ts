// Input parsing and the project/organization check, through the real fetch
// handler and the real routers.

import { expect, mock, test } from 'bun:test';
import { stubHttpCtx } from '../../test/rpc-fixtures';
import { dashboardRouter } from '../modules/dashboard/dashboard.rpc';
import { notificationRouter } from '../modules/notification/notification.rpc';
import { organizationRouter } from '../modules/organization/organization.rpc';
import { reportRouter } from '../modules/report/report.rpc';
import { createTRPCRouter } from './base';
import { TRPCForbiddenError } from './errors';
import { createTrpcFetchHandler } from './handler';

const OWN_PROJECT = 'proj_own';
const OWN_ORGANIZATION = 'org_own';
const OTHER_PROJECT = 'proj_other';
const OTHER_ORGANIZATION = 'org_other';

const router = createTRPCRouter({
  dashboard: dashboardRouter,
  report: reportRouter,
  notification: notificationRouter,
  organization: organizationRouter,
});

function mount(session?: unknown) {
  const reached = mock((_scope: string) => undefined);
  const services = {
    auth: {
      requireProjectAccess: ({ projectId }: { projectId: string }) => {
        if (projectId !== OWN_PROJECT) {
          throw new TRPCForbiddenError(
            'You do not have access to this project'
          );
        }
        return Promise.resolve({ level: 'read' });
      },
      getOrganizationAccess: ({ organizationId }: { organizationId: string }) =>
        Promise.resolve(
          organizationId === OWN_ORGANIZATION ? { role: 'member' } : null
        ),
    },
    dashboard: {
      getDashboardsByProjectId: (projectId: string) => {
        reached(projectId);
        return Promise.resolve([{ id: 'dash_1', projectId }]);
      },
      getDashboardById: (_id: string, projectId: string) => {
        reached(projectId);
        return Promise.resolve({ id: 'dash_1', projectId });
      },
    },
    report: {
      getReportsByDashboardId: () => Promise.resolve([{ id: 'report_1' }]),
    },
    organization: {
      get: (organizationId: string) => {
        reached(organizationId);
        return Promise.resolve({ id: organizationId });
      },
    },
  };
  const db = {
    notification: {
      findMany: ({ where }: { where: { projectId: string } }) => {
        reached(where.projectId);
        return Promise.resolve([]);
      },
    },
  };
  const { ctx, logger } = stubHttpCtx(
    { services, db } as unknown as Parameters<typeof stubHttpCtx>[0],
    session
  );
  const handler = createTrpcFetchHandler({
    router,
    logger,
    cookieOptions: {},
  });

  return {
    reached,
    query: (path: string, rawJson: string) =>
      handler(
        new Request(
          `https://api.openpanel.dev/trpc/${path}?input=${encodeURIComponent(
            `{"json":${rawJson}}`
          )}`
        ),
        ctx
      ),
  };
}

const PROCEDURES = [
  {
    path: 'dashboard.list',
    own: `{"projectId":"${OWN_PROJECT}"}`,
    other: `{"projectId":"${OTHER_PROJECT}"}`,
  },
  {
    path: 'report.list',
    own: `{"dashboardId":"dash_1","projectId":"${OWN_PROJECT}"}`,
    other: `{"dashboardId":"dash_1","projectId":"${OTHER_PROJECT}"}`,
  },
  {
    path: 'notification.list',
    own: `{"projectId":"${OWN_PROJECT}"}`,
    other: `{"projectId":"${OTHER_PROJECT}"}`,
  },
  {
    path: 'organization.get',
    own: `{"organizationId":"${OWN_ORGANIZATION}"}`,
    other: `{"organizationId":"${OTHER_ORGANIZATION}"}`,
  },
] as const;

for (const procedure of PROCEDURES) {
  test(`${procedure.path} answers for the caller's own project or organization`, async () => {
    const { query, reached } = mount();

    const response = await query(procedure.path, procedure.own);

    expect(response.status).toBe(200);
    expect(reached).toHaveBeenCalled();
  });

  test(`${procedure.path} rejects another project or organization`, async () => {
    const { query, reached } = mount();

    const response = await query(procedure.path, procedure.other);

    expect(response.status).toBe(403);
    expect(reached).not.toHaveBeenCalled();
  });

  for (const key of ['__proto__', 'constructor', 'prototype']) {
    test(`${procedure.path} rejects input with a "${key}" key`, async () => {
      const { query, reached } = mount();

      const response = await query(
        procedure.path,
        `{"${key}":${procedure.other}}`
      );

      expect(response.status).toBe(400);
      expect(reached).not.toHaveBeenCalled();
    });
  }
}

test('rejects a reserved key deep inside the input', async () => {
  const { query, reached } = mount();

  const response = await query(
    'dashboard.list',
    `{"projectId":"${OWN_PROJECT}","filters":[{"a":{"constructor":{"x":1}}}]}`
  );

  expect(response.status).toBe(400);
  expect(reached).not.toHaveBeenCalled();
});

test('rejects a projectId that is not a string', async () => {
  const { query, reached } = mount();

  const response = await query('dashboard.list', '{"projectId":["proj_own"]}');

  expect(response.status).toBe(400);
  expect(reached).not.toHaveBeenCalled();
});

test('rejects a non-string organizationId even when the project is not accessible', async () => {
  const { query, reached } = mount();

  const response = await query(
    'dashboard.list',
    `{"projectId":"${OTHER_PROJECT}","organizationId":[]}`
  );

  expect(response.status).toBe(400);
  expect(reached).not.toHaveBeenCalled();
});

test('a signed-out caller gets 401 even when the input is not plain', async () => {
  const { query, reached } = mount({ session: null, user: null, userId: null });

  const response = await query(
    'dashboard.list',
    `{"projectId":"${OWN_PROJECT}","constructor":{}}`
  );

  expect(response.status).toBe(401);
  expect(reached).not.toHaveBeenCalled();
});
