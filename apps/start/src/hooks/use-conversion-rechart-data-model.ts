import { previousRateOn } from '@openpanel/core/modules/chart/chart.constants';
import { useMemo } from 'react';
import type { RouterOutputs } from '@/trpc/client';

type ConversionSeries = RouterOutputs['chart']['conversion']['current'];

interface ConversionAxis {
  /** Every date of the report, also those only hidden series have data on. */
  dates: string[];
  /** The last date the previous period can be compared on. */
  previousUntil: string | null;
}

/** Every date any series has data on, in order. The server leaves out a series' empty dates. */
export function getConversionDates(
  series: { data: { date: string }[] }[]
): string[] {
  return [
    ...new Set(series.flatMap((serie) => serie.data.map((item) => item.date))),
  ].sort();
}

export function toConversionRechartData(
  series: ConversionSeries,
  { dates, previousUntil }: ConversionAxis
) {
  const seriesWithLookup = series.map((serie) => ({
    serie,
    pointByDate: new Map(serie.data.map((item) => [item.date, item])),
  }));

  return dates.map((date) => {
    const dataPoint: Record<string, string | number | undefined> = {
      date,
      timestamp: new Date(date).getTime(),
    };
    for (const { serie, pointByDate } of seriesWithLookup) {
      const point = pointByDate.get(date);
      dataPoint[`${serie.id}:rate`] = point?.rate ?? 0;
      dataPoint[`${serie.id}:previousRate`] = previousRateOn(
        date,
        serie.previousRateByDate,
        previousUntil
      );
      dataPoint[`${serie.id}:total`] = point?.total ?? 0;
      dataPoint[`${serie.id}:conversions`] = point?.conversions ?? 0;
    }
    return dataPoint;
  });
}

export function useConversionRechartDataModel(
  series: ConversionSeries,
  { dates, previousUntil }: ConversionAxis
) {
  return useMemo(
    () => toConversionRechartData(series, { dates, previousUntil }),
    [series, dates, previousUntil]
  );
}
