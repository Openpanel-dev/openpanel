// Lines a conversion chart's previous period up with its current one: series by
// breakdown value, buckets by their place in the period.

import type { IInterval } from '../../report/report.constants';

const MONTHS_PER_YEAR = 12;
const DATE_LENGTH = 'yyyy-MM-dd'.length;
const DATE_TIME_LENGTH = 'yyyy-MM-dd HH:mm:ss'.length;

const INTERVAL_MS: Record<Exclude<IInterval, 'month'>, number> = {
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
};

interface Point {
  date: string;
  rate: number;
}

interface Serie {
  id: string;
  data: Point[];
}

/** Read as UTC, so a clock change in either period does not shift the hours after it. */
function wallClock(value: string): Date {
  const date = value.slice(0, DATE_LENGTH);
  const time =
    value.slice(DATE_LENGTH + 1, DATE_TIME_LENGTH).trim() || '00:00:00';
  return new Date(`${date}T${time}Z`);
}

/** How many buckets after the period's first one this bucket comes. */
function bucketPlace(
  bucket: string,
  periodStart: string,
  interval: IInterval
): number {
  const bucketDate = wallClock(bucket);
  const startDate = wallClock(periodStart);
  if (interval === 'month') {
    const years = bucketDate.getUTCFullYear() - startDate.getUTCFullYear();
    return (
      years * MONTHS_PER_YEAR +
      bucketDate.getUTCMonth() -
      startDate.getUTCMonth()
    );
  }
  // The first bucket can open before the period does (a week that starts
  // mid-week), never a whole bucket earlier. Rounding up puts it at 0.
  const elapsed = bucketDate.getTime() - startDate.getTime();
  return Math.ceil(elapsed / INTERVAL_MS[interval]);
}

/**
 * The previous period's rates, keyed by series id and then by the current
 * chart's dates. Only rates above zero are listed: a series that has an entry
 * reads 0 on the other dates up to `until`, the last date the previous period
 * reached. A series without previous data has no entry.
 */
export function previousRatesBySerie({
  current,
  previous,
  currentStart,
  previousStart,
  interval,
}: {
  current: Serie[];
  previous: Serie[];
  currentStart: string;
  previousStart: string;
  interval: IInterval;
}): { until: string | null; byId: Map<string, Record<string, number>> } {
  const dateByPlace = new Map<number, string>();
  for (const { date } of current.flatMap((serie) => serie.data)) {
    dateByPlace.set(bucketPlace(date, currentStart, interval), date);
  }

  const currentIds = new Set(current.map((serie) => serie.id));
  const byId = new Map<string, Record<string, number>>();
  let lastPlace = -1;
  for (const serie of previous) {
    const rates: Record<string, number> = {};
    for (const point of serie.data) {
      const place = bucketPlace(point.date, previousStart, interval);
      lastPlace = Math.max(lastPlace, place);
      const date = dateByPlace.get(place);
      if (date && point.rate > 0) {
        rates[date] = point.rate;
      }
    }
    if (serie.data.length > 0 && currentIds.has(serie.id)) {
      byId.set(serie.id, rates);
    }
  }

  const comparableDates = [...dateByPlace]
    .filter(([place]) => place <= lastPlace)
    .map(([, date]) => date)
    .sort();
  return { until: comparableDates.at(-1) ?? null, byId };
}

/** Applies the limit to the previous series, keeping those the current chart shows. */
export function limitPrevious<T extends Serie>(
  previous: T[],
  current: Serie[],
  limit: number | undefined
): T[] {
  if (!limit || previous.length <= limit) {
    return previous;
  }
  const currentIds = new Set(current.map((serie) => serie.id));
  return [
    ...previous.filter((serie) => currentIds.has(serie.id)),
    ...previous.filter((serie) => !currentIds.has(serie.id)),
  ].slice(0, limit);
}
