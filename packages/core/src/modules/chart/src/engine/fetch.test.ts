import { expect, mock, test } from 'bun:test';
import type { ServiceDeps } from '../../../../services';
import { BadRequestError } from '../../../../shared/errors';
import { MAX_SERIES } from '../../../../shared/group-by-labels';
import type { IReportInputWithDates } from '../../../report/report.constants';
import { seriesRowLimit } from '../sql';
import { fetch } from './fetch';
import { plan } from './plan';

const RANGE = {
  startDate: '2026-04-28 00:00:00',
  endDate: '2026-05-04 23:59:59',
  interval: 'month' as const,
};

interface Row {
  label_0: string;
  label_1: string;
  count: number;
  date: string;
  [label: `label_${number}`]: string;
}

const CHUNK_ROWS = 1000;
const DATE = '2026-04-01 00:00:00';

/** Rows of one series, so only the row count can give a cut result away. */
function sameSeriesRows(count: number): Row[] {
  return Array.from({ length: count }, () => ({
    label_0: 'screen_view',
    label_1: '/',
    count: 1,
    date: DATE,
  }));
}

function uniqueSeriesRows(count: number): Row[] {
  return Array.from({ length: count }, (_, i) => ({
    label_0: 'screen_view',
    label_1: `/${i}`,
    count: 1,
    date: DATE,
  }));
}

function fetchRows(
  rows: Row[],
  { readRows = { count: 0 }, close = mock(), breakdowns = ['path'] } = {}
) {
  async function* stream() {
    const lines = rows.map((row) => ({ text: JSON.stringify(row) }));
    for (let start = 0; start < lines.length; start += CHUNK_ROWS) {
      const chunk = lines.slice(start, start + CHUNK_ROWS);
      readRows.count += chunk.length;
      yield chunk;
    }
  }
  const deps = {
    ch: { query: async () => ({ stream, close }) },
    logger: { info: () => undefined },
  } as unknown as ServiceDeps;
  const input: IReportInputWithDates = {
    ...RANGE,
    projectId: 'project',
    chartType: 'linear',
    range: 'custom',
    previous: false,
    metric: 'sum',
    breakdowns: breakdowns.map((name) => ({ id: name, name })),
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
  await expect(
    fetchRows(sameSeriesRows(seriesRowLimit(RANGE)))
  ).rejects.toThrow(BadRequestError);
});

test('charts a breakdown result one row short of the limit', async () => {
  await expect(
    fetchRows(sameSeriesRows(seriesRowLimit(RANGE) - 1))
  ).resolves.toHaveLength(1);
});

test('charts as many series as the cap, fill rows not counted', async () => {
  const fillRow: Row = {
    label_0: '',
    label_1: '',
    count: 0,
    date: '2026-05-01 00:00:00',
  };
  const series = await fetchRows([...uniqueSeriesRows(MAX_SERIES), fillRow]);

  expect(series).toHaveLength(MAX_SERIES);
  expect(series[0]?.data).toEqual([
    { date: DATE, count: 1, total_count: undefined },
    { date: '2026-05-01 00:00:00', count: 0, total_count: 0 },
  ]);
});

test('stops reading once a result holds too many series', async () => {
  const readRows = { count: 0 };
  const close = mock();

  await expect(
    fetchRows(uniqueSeriesRows(MAX_SERIES * 2), { readRows, close })
  ).rejects.toThrow(`more than ${MAX_SERIES} series`);
  expect(readRows.count).toBeLessThanOrEqual(MAX_SERIES + CHUNK_ROWS);
  expect(close).toHaveBeenCalledTimes(1);
});

test('tells series apart by every breakdown when it stops early', async () => {
  const readRows = { count: 0 };
  const rows = uniqueSeriesRows(MAX_SERIES * 2).map((row) => ({
    ...row,
    label_1: 'SE',
    label_2: 'Chrome',
    label_3: 'Mac',
    label_4: row.label_1,
  }));

  await expect(
    fetchRows(rows, {
      readRows,
      breakdowns: ['country', 'browser', 'os', 'path'],
    })
  ).rejects.toThrow(`more than ${MAX_SERIES} series`);
  expect(readRows.count).toBeLessThanOrEqual(MAX_SERIES + CHUNK_ROWS);
});

test('counts labels that differ only in padding as one series', async () => {
  const rows = uniqueSeriesRows(MAX_SERIES);
  const padded = { ...rows[0]!, label_1: `${rows[0]!.label_1}\u0000` };

  await expect(fetchRows([...rows, padded])).resolves.toHaveLength(MAX_SERIES);
});
