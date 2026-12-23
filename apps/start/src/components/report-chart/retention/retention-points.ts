import { average } from '@openpanel/shared';
import type { RouterOutputs } from '@/trpc/client';

type CohortRow = RouterOutputs['chart']['cohort'][number];

// bklit's x axis is a time axis; periods since the cohort start are laid out
// as consecutive days from the epoch and read back by the axis formatter.
export const PERIOD_MS = 86_400_000;

/** `percentage`, `average` and `retained` are null for a period no cohort has reached yet. */
export interface RetentionPoint {
  [key: string]: unknown;
  date: Date;
  period: number;
  percentage: number | null;
  average: number | null;
  retained: number | null;
  total: number;
}

/** Mean of the curve in percent, over the periods at least one cohort has reached; null when there are none. */
export function retentionAverageRate(
  averageRow: CohortRow | undefined
): number | null {
  const percentages = averageRow?.percentages ?? [];
  return percentages.some((rate) => rate !== null)
    ? average(percentages, true) * 100
    : null;
}

/** Unreached periods keep their place on the x axis but draw nothing. */
export function buildRetentionPoints(
  averageRow: CohortRow | undefined
): RetentionPoint[] {
  if (!averageRow) {
    return [];
  }
  const averageRate = retentionAverageRate(averageRow);
  return averageRow.percentages.map((rate, period) => ({
    date: new Date(period * PERIOD_MS),
    period,
    percentage: rate === null ? null : rate * 100,
    average: rate === null ? null : averageRate,
    retained: averageRow.values[period] ?? null,
    total: averageRow.sum,
  }));
}
