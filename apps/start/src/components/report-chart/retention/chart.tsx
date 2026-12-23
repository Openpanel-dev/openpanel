import { round } from '@openpanel/shared';
import { curveMonotoneX } from 'd3-shape';
import { useCallback, useMemo } from 'react';
import { useChartChrome } from '../common/chart-size';
import { POINT_MARKER } from '../common/time-series';
import { useReportChartContext } from '../context';
import {
  buildRetentionPoints,
  PERIOD_MS,
  type RetentionPoint,
  retentionAverageRate,
} from './retention-points';
import { Area, AreaChart } from '@/components/charts/area-chart';
import { Grid } from '@/components/charts/grid';
import { Line } from '@/components/charts/line';
import { OPChartTooltip } from '@/components/charts/op-tooltip';
import { XAxis } from '@/components/charts/x-axis';
import { YAxis } from '@/components/charts/y-axis';
import { useNumber } from '@/hooks/use-numer-formatter';
import type { RouterOutputs } from '@/trpc/client';
import { cn } from '@/utils/cn';
import { getChartColor } from '@/utils/theme';

const RETENTION_COLOR = getChartColor(0);
const AVERAGE_COLOR = getChartColor(1);

interface Props {
  data: RouterOutputs['chart']['cohort'];
}

const periodOf = (date: Date) => Math.round(date.getTime() / PERIOD_MS);

export function Chart({ data }: Props) {
  const {
    report: { interval },
    isEditMode,
  } = useReportChartContext();
  const chrome = useChartChrome();
  const number = useNumber();
  const averageRow = data[0];
  const averageRate = retentionAverageRate(averageRow);

  const points = useMemo(() => buildRetentionPoints(averageRow), [averageRow]);

  // One point has no line, only a speck the width of its stroke.
  const isSinglePoint =
    points.filter((point) => point.percentage !== null).length === 1;

  const formatPeriod = useCallback((date: Date) => String(periodOf(date)), []);

  return (
    <div
      className={cn('relative h-full w-full', isEditMode && 'card p-4')}
      data-report-chart="retention"
    >
      <AreaChart
        animationDuration={0}
        aspectRatio="auto"
        className="h-full"
        data={points}
        formatDateLabel={formatPeriod}
        margin={chrome.margin}
        style={{ touchAction: 'pan-y' }}
        xDataKey="date"
      >
        <Grid horizontal />
        {chrome.showYAxis && <YAxis formatValue={(value) => `${value}%`} />}
        {chrome.showXAxis && <XAxis numTicks={chrome.xAxisTicks} />}
        <Area
          animate={false}
          curve={curveMonotoneX}
          dataKey="percentage"
          fill={RETENTION_COLOR}
          markers={POINT_MARKER}
          showMarkers={isSinglePoint}
          stroke={RETENTION_COLOR}
        />
        <Line
          animate={false}
          dashArray="4,4"
          dashFromIndex={0}
          dataKey="average"
          showHighlight={false}
          stroke={AVERAGE_COLOR}
          strokeWidth={1.5}
        />
        <OPChartTooltip<RetentionPoint>
          datePill={false}
          rows={(point) => [
            {
              color: RETENTION_COLOR,
              label: 'Retention rate',
              value: point.percentage,
              format: (value) => number.formatWithUnit(value / 100, '%'),
              sub: [
                { label: 'Retained users', value: point.retained },
                { label: 'Total users', value: point.total },
              ],
            },
          ]}
          showCrosshair
          showDots
          title={(point) => (
            <span className="capitalize">
              {interval} {point.period}
            </span>
          )}
        />
      </AreaChart>
      {averageRate !== null && (
        <div
          className="pointer-events-none absolute top-2 right-3 font-medium text-xs"
          style={{ color: AVERAGE_COLOR }}
        >
          Average ({round(averageRate, 2)} %)
        </div>
      )}
    </div>
  );
}
