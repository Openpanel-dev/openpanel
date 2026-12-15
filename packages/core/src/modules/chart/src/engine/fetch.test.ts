import { expect, test } from 'bun:test';
import type { ServiceDeps } from '../../../../services';
import { BadRequestError } from '../../../../shared/errors';
import type { IReportInputWithDates } from '../../../report/report.constants';
import { seriesRowLimit } from '../sql';
import { fetch } from './fetch';
import { plan } from './plan';

const RANGE = {
  startDate: '2026-04-28 00:00:00',
  endDate: '2026-05-04 23:59:59',
  interval: 'month' as const,
};

function fetchRows(rowCount: number) {
  // Every row is the same series, so only the row count can give the cut away.
  const row = {
    label_0: 'screen_view',
    label_1: '/',
    count: 1,
    date: '2026-04-01 00:00:00',
  };
  const data = Array.from({ length: rowCount }, () => row);
  const deps = {
    ch: { query: async () => ({ json: async () => ({ data, meta: [] }) }) },
    logger: { info: () => undefined },
  } as unknown as ServiceDeps;
  const input: IReportInputWithDates = {
    ...RANGE,
    projectId: 'project',
    chartType: 'linear',
    range: 'custom',
    previous: false,
    metric: 'sum',
    breakdowns: [{ id: 'b', name: 'path' }],
    series: [],
  };
  return fetch(
    deps,
    plan({
      ...input,
      timezone: 'UTC',
      series: [
        {
          type: 'event',
          id: 'A',
          name: 'screen_view',
          segment: 'event',
          filters: [],
        },
      ],
    })
  );
}

test('rejects a breakdown result cut short by the row limit', async () => {
  await expect(fetchRows(seriesRowLimit(RANGE))).rejects.toThrow(
    BadRequestError
  );
});

test('charts a breakdown result one row short of the limit', async () => {
  await expect(fetchRows(seriesRowLimit(RANGE) - 1)).resolves.toHaveLength(1);
});
