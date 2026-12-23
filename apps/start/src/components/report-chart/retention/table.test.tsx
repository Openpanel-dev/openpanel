// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { CohortTable } from './table';

const report = vi.hoisted(() => ({
  current: {
    unit: '%' as string | undefined,
    interval: 'day',
    name: 'Retention',
  },
}));

vi.mock('../context', () => ({
  useReportChartContext: () => ({ report: report.current }),
}));

const downloadCsv = vi.hoisted(() => vi.fn());
vi.mock('@/components/report-table/csv', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/report-table/csv')>()),
  downloadCsv,
}));

// 2026-12-21 has not reached day 2; nobody from 2026-12-20 came back that day.
const ROWS = [
  {
    cohort_interval: '2026-12-21',
    sum: 50,
    values: [50, 15, null],
    percentages: [1, 0.3, null],
  },
  {
    cohort_interval: '2026-12-20',
    sum: 80,
    values: [80, 28, 0],
    percentages: [1, 0.35, 0],
  },
  {
    cohort_interval: '2026-12-19',
    sum: 120,
    values: [120, 48, 32],
    percentages: [1, 0.4, 0.27],
  },
];

const UNREACHED = {
  sum: 50,
  values: [50, 15, null],
  percentages: [1, 0.3, null],
};

function renderTable(unit: string | undefined, rows = ROWS) {
  report.current = { ...report.current, unit };
  const { container } = render(<CohortTable data={rows} />);
  const cohorts = () =>
    [...container.querySelectorAll('[data-report-table-row]')].map((row) =>
      row.getAttribute('data-report-table-row')
    );
  const lastCell = (cohort: string) =>
    container.querySelector(`[data-report-table-row="${cohort}"]`)
      ?.lastElementChild?.textContent;
  return { cohorts, lastCell };
}

describe('CohortTable', () => {
  afterEach(() => {
    cleanup();
    downloadCsv.mockClear();
  });

  test.each([
    ['%', '0 %'],
    [undefined, '0'],
  ])('with unit %s, an unreached period is empty and a zero is not', (unit, zero) => {
    const { lastCell } = renderTable(unit);
    expect(lastCell('2026-12-21')).toBe('–');
    expect(lastCell('2026-12-20')).toBe(zero);
  });

  test('sorts unreached periods last in both directions', () => {
    const { cohorts } = renderTable('%');
    const day2 = screen.getByRole('button', { name: 'day 2' });

    fireEvent.click(day2);
    expect(cohorts()).toEqual(['2026-12-19', '2026-12-20', '2026-12-21']);
    fireEvent.click(day2);
    expect(cohorts()).toEqual(['2026-12-20', '2026-12-19', '2026-12-21']);
  });

  test.each([
    ['descending', 1],
    ['ascending', 2],
  ])('with period sorted %s, orders unreached cohorts by the second column', (_, clicks) => {
    const { cohorts } = renderTable('%', [
      { ...UNREACHED, cohort_interval: 'a', sum: 30 },
      { ...UNREACHED, cohort_interval: 'b', sum: 50 },
      { ...UNREACHED, cohort_interval: 'c', sum: 40 },
      { ...UNREACHED, cohort_interval: 'zero', percentages: [1, 0.3, 0] },
    ]);
    const total = screen.getByRole('button', { name: 'Total profiles' });
    for (let click = 0; click < clicks; click++) {
      fireEvent.click(screen.getByRole('button', { name: 'day 2' }));
    }

    fireEvent.click(total, { shiftKey: true });
    expect(cohorts()).toEqual(['zero', 'b', 'c', 'a']);
    fireEvent.click(total, { shiftKey: true });
    expect(cohorts()).toEqual(['zero', 'a', 'c', 'b']);
  });

  test('exports an unreached period as an empty CSV field', () => {
    renderTable('%');
    fireEvent.click(screen.getByRole('button', { name: 'CSV' }));

    expect(downloadCsv.mock.calls[0]?.[1]).toBe(
      [
        'Cohort,Total profiles,< day 1,day 1,day 2',
        '2026-12-21,50,1,0.3,',
        '2026-12-20,80,1,0.35,0',
        '2026-12-19,120,1,0.4,0.27',
      ].join('\n')
    );
  });
});
