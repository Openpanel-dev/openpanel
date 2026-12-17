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
 * Per series id, the previous period's rate for each bucket of the current
 * chart. A series without previous data has no entry. One with previous data
 * reads 0 where it had none, up to the last bucket the previous period reached.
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
}): Map<string, Record<string, number>> {
  const ratesById = new Map<string, Map<number, number>>();
  let lastPlace = -1;
  for (const serie of previous) {
    if (serie.data.length === 0) {
      continue;
    }
    const rates = new Map<number, number>();
    for (const point of serie.data) {
      const place = bucketPlace(point.date, previousStart, interval);
      rates.set(place, point.rate);
      lastPlace = Math.max(lastPlace, place);
    }
    ratesById.set(serie.id, rates);
  }

  const dates = new Set(
    current.flatMap((serie) => serie.data.map((point) => point.date))
  );
  const comparableBuckets = [...dates]
    .map((date) => ({ date, place: bucketPlace(date, currentStart, interval) }))
    .filter(({ place }) => place <= lastPlace);

  const result = new Map<string, Record<string, number>>();
  for (const { id } of current) {
    const rates = ratesById.get(id);
    if (rates) {
      result.set(
        id,
        Object.fromEntries(
          comparableBuckets.map(({ date, place }) => [
            date,
            rates.get(place) ?? 0,
          ])
        )
      );
    }
  }
  return result;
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
