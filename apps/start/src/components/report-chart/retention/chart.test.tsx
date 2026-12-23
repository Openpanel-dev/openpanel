// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Chart } from './chart';

vi.mock('../context', () => ({
  useReportChartContext: () => ({
    report: { interval: 'day' },
    isEditMode: false,
    sizeTier: 'wide',
    options: {},
  }),
}));

vi.mock('@visx/responsive', () => ({
  useParentSize: () => ({
    parentRef: { current: null },
    width: 700,
    height: 300,
  }),
}));

function renderChart(percentages: (number | null)[]) {
  const { container } = render(
    <Chart
      data={[
        {
          cohort_interval: 'Weighted Average',
          sum: 100,
          values: percentages.map((rate) => rate && rate * 100),
          percentages,
        },
      ]}
    />
  );
  return container.querySelectorAll('circle');
}

describe('retention chart', () => {
  beforeEach(() => {
    // jsdom has no SVG geometry.
    Object.assign(SVGElement.prototype, {
      getTotalLength: () => 0,
      getPointAtLength: () => ({ x: 0, y: 0 }),
    });
  });
  afterEach(cleanup);

  test('marks the only reached period, which has no line to show it', () => {
    expect(renderChart([1, null, null, null])).toHaveLength(1);
  });

  test('has no markers once there is a line', () => {
    expect(renderChart([1, 0.4, null, null])).toHaveLength(0);
  });

  test('names no average while no period is reached', () => {
    renderChart([null, null, null]);
    expect(screen.queryByText(/Average/)).toBeNull();
  });

  test('names an average of 0 when nobody came back', () => {
    renderChart([0, 0, null]);
    expect(screen.getByText('Average (0 %)')).toBeTruthy();
  });
});
