// `GET /export/charts` through `app.handle()`, with client auth, the project
// timezone and the chart engine mocked so nothing reaches a database.

import {
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  test,
} from 'bun:test';
import { stubAppDeps } from '../../../test/http-fixtures';
import type { ClientAuthResult } from '../../http/client-auth';
import type { IReportInput } from '../report/report.constants';
import { getChartStartEndDate } from '../report/src/chart-dates';

const TIMEZONE = 'America/New_York';

const authenticateClient = mock(
  (): Promise<ClientAuthResult> =>
    Promise.resolve({
      ok: true,
      client: {
        id: 'client-1',
        projectId: 'proj-1',
        organizationId: 'org-1',
        type: 'read',
        secretVerified: true,
      },
    })
);
const execute = mock((_input: IReportInput) => Promise.resolve({}));

mock.module('../../http/client-auth', () => ({ authenticateClient }));

const actualOrganization = await import('../organization/organization.service');
mock.module('../organization/organization.service', () => ({
  ...actualOrganization,
  getSettingsForProject: () => Promise.resolve({ timezone: TIMEZONE }),
}));

const actualChart = await import('../chart/chart.service');
mock.module('../chart/chart.service', () => ({
  ...actualChart,
  createChartService: () => ({ execute }),
}));

let exportRoutes: typeof import('./export.routes').exportRoutes;

beforeAll(async () => {
  ({ exportRoutes } = await import('./export.routes'));
});

beforeEach(() => {
  execute.mockClear();
});

afterEach(() => {
  setSystemTime();
});

/** The window the chart engine queries for the given querystring. */
async function exportedWindow(params: Record<string, string>) {
  const query = new URLSearchParams(params);
  await exportRoutes(stubAppDeps().deps).handle(
    new Request(`http://localhost/export/charts?${query}`)
  );
  const [input] = execute.mock.calls[0]!;
  return getChartStartEndDate(input, TIMEZONE);
}

test('dates without a time cover whole days of the project', async () => {
  expect(
    await exportedWindow({ startDate: '2026-03-01', endDate: '2026-03-03' })
  ).toEqual({
    startDate: '2026-03-01 00:00:00',
    endDate: '2026-03-03 23:59:59',
  });
});

test('timestamps are converted to the project timezone', async () => {
  expect(
    await exportedWindow({
      startDate: '2026-03-01T05:00:00Z',
      endDate: '2026-03-03T17:00:00Z',
    })
  ).toEqual({
    startDate: '2026-03-01 00:00:00',
    endDate: '2026-03-03 12:00:00',
  });
});

test('a start date without an end date runs to the end of the range', async () => {
  // Still 14 May in New York.
  setSystemTime(new Date('2026-05-15T02:00:00.000Z'));
  expect(
    await exportedWindow({ startDate: '2026-03-01', range: '7d' })
  ).toEqual({
    startDate: '2026-03-01 00:00:00',
    endDate: '2026-05-15 00:00:00',
  });
});

test('an unparseable date is treated as absent', async () => {
  setSystemTime(new Date('2026-05-15T02:00:00.000Z'));
  expect(
    await exportedWindow({ startDate: '2026-13-45', range: '7d' })
  ).toEqual({
    startDate: '2026-05-07 00:00:00',
    endDate: '2026-05-15 00:00:00',
  });
});
