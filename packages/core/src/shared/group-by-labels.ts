import { BadRequestError } from './errors';

// Every group is padded to every date, so groups x dates is what a chart
// allocates. A 12-month chart with three breakdowns needs about 1.7 M.
export const MAX_SERIES_POINTS = 2_000_000;

// A series costs far more than its points: names, filters and metrics are
// built for each one.
export const MAX_SERIES = 10_000;

const NARROW_BREAKDOWN_HINT = 'Add a filter or use fewer breakdowns.';

/** A result that reached its query's LIMIT may be cut short, so it is never charted. */
export function assertCompleteSeriesRows(
  rowCount: number,
  rowLimit: number
): void {
  if (rowCount >= rowLimit) {
    throw new BadRequestError(
      `The breakdown has too many series to chart. ${NARROW_BREAKDOWN_HINT}`
    );
  }
}

export function assertSeriesCount(seriesCount: number): void {
  if (seriesCount > MAX_SERIES) {
    throw new BadRequestError(
      `The breakdown splits into more than ${MAX_SERIES} series, too many to chart. ${NARROW_BREAKDOWN_HINT}`
    );
  }
}

export interface ISerieDataItem {
  label_0: string | null | undefined;
  label_1?: string | null | undefined;
  label_2?: string | null | undefined;
  label_3?: string | null | undefined;
  count: number;
  total_count?: number;
  date: string;
}

interface GroupedDataPoint {
  date: string;
  count: number;
  total_count?: number;
}

interface GroupedResult {
  name: string[]; // [label_0, label_1, label_2, label_3]
  data: GroupedDataPoint[];
}

const LABEL_PREFIX = 'label_';
const DECIMAL_RADIX = 10;

function labelIndex(key: string): number {
  return Number.parseInt(key.slice(LABEL_PREFIX.length), DECIMAL_RADIX);
}

/** The label columns, in order. A fill row carries fewer, so a real row is asked. */
function labelKeysOf(data: ISerieDataItem[]): (keyof ISerieDataItem)[] {
  const row = data.find((item) => item.label_0) ?? data[0] ?? {};
  return Object.keys(row)
    .filter((key) => key.startsWith(LABEL_PREFIX))
    .sort((a, b) => labelIndex(a) - labelIndex(b)) as (keyof ISerieDataItem)[];
}

// An unset value keeps its slot as '' while a later label is set, so name[i]
// is always label_i and the chart engine can map it back to breakdown i.
function rowLabels(
  row: ISerieDataItem,
  labelKeys: (keyof ISerieDataItem)[]
): string[] {
  const labels: string[] = [];
  for (const key of labelKeys) {
    const value = row[key];
    labels.push(typeof value === 'string' ? value : '');
  }
  while (labels.length > 0 && labels.at(-1) === '') {
    labels.pop();
  }
  return labels;
}

export function groupByLabels(data: ISerieDataItem[]): GroupedResult[] {
  assertCompleteSeriesRows(data.length, MAX_SERIES_POINTS + 1);

  const labelKeys = labelKeysOf(data);
  const groupedMap = new Map<string, GroupedResult>();
  const timestamps = new Set<string>();
  let seriesCount = 0;
  data.forEach((row) => {
    timestamps.add(row.date);
    const labels = rowLabels(row, labelKeys);

    const labelKey = labels.join(':::');

    if (!groupedMap.has(labelKey)) {
      // The fill rows' unnamed group is dropped below, so it isn't counted.
      seriesCount += labels.length > 0 ? 1 : 0;
      assertSeriesCount(seriesCount);
      groupedMap.set(labelKey, {
        name: labels,
        data: [],
      });
    }

    const group = groupedMap.get(labelKey)!;
    group.data.push({
      date: row.date,
      count: row.count,
      total_count: row.total_count,
    });
  });

  if (seriesCount * timestamps.size > MAX_SERIES_POINTS) {
    throw new BadRequestError(
      `The breakdown splits into ${seriesCount} series over ${timestamps.size} intervals, too many to chart. ${NARROW_BREAKDOWN_HINT}`
    );
  }

  // Every group is padded to the full set of dates so all series share an
  // x-axis. A Map lookup instead of a `.find()` per date: that scan was
  // O(groups x dates x points), and a 12-month chart with three breakdowns
  // reaches 4,640 groups over 365 dates.
  const allDates = Array.from(timestamps);
  return Array.from(groupedMap.values())
    .filter((group) => group.name.length > 0)
    .map((group) => {
      const byDate = new Map(group.data.map((dp) => [dp.date, dp]));
      return {
        ...group,
        data: allDates.map(
          (date) => byDate.get(date) ?? { date, count: 0, total_count: 0 }
        ),
      };
    });
}
