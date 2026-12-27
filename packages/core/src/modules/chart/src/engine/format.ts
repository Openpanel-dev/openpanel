import { average, max, min, round, slug, sum } from '@openpanel/shared';
import type { FinalChart } from '../../../report/report.constants';
import { alphabetIds } from '../../../report/report.constants';
import { getPreviousMetric } from '../../../report/src/previous-metric';
import type { ConcreteSeries } from './types';

/** What pairs a series with its previous period: the definition and the breakdown values. */
function periodKey(serie: ConcreteSeries): string {
  return `${serie.definitionIndex}:::${serie.name.slice(1).join(':::')}`;
}

function getPeriodRate({ period }: ConcreteSeries): number | undefined {
  return period?.kind === 'rate' ? round(period.value, 2) : undefined;
}

/**
 * The values a series' sum and average run over. Daily rates neither add up nor
 * average to the period's rate, so a rate has one value: that of the period.
 */
function getSummaryValues(serie: ConcreteSeries): number[] {
  const rate = getPeriodRate(serie);
  return rate === undefined ? serie.data.map((point) => point.count) : [rate];
}

/**
 * Format concrete series into FinalChart format (backward compatible)
 * TODO: Migrate frontend to use cleaner ChartResponse format
 */
export function format(
  concreteSeries: ConcreteSeries[],
  definitions: Array<{
    id?: string;
    type: 'event' | 'formula';
    displayName?: string;
    formula?: string;
    name?: string;
    hideSeries?: string[];
  }>,
  includeAlphaIds: boolean,
  previousSeries: ConcreteSeries[] | null = null,
  limit: number | undefined = undefined
): FinalChart {
  // Collect definition indices that should be hidden from the chart.
  // A formula can opt to hide any of the series it references (by alpha ID)
  // so the chart only shows the formula result without the input series.
  const hiddenDefinitionIndices = new Set<number>();
  for (const definition of definitions) {
    if (definition.type !== 'formula' || !definition.hideSeries?.length) {
      continue;
    }
    for (const alphaId of definition.hideSeries) {
      const index = alphabetIds.indexOf(
        alphaId as (typeof alphabetIds)[number]
      );
      if (index >= 0) {
        hiddenDefinitionIndices.add(index);
      }
    }
  }

  const visibleConcreteSeries =
    hiddenDefinitionIndices.size > 0
      ? concreteSeries.filter(
          (cs) => !hiddenDefinitionIndices.has(cs.definitionIndex)
        )
      : concreteSeries;

  const previousByKey = new Map<string, ConcreteSeries>();
  for (const serie of previousSeries ?? []) {
    const key = periodKey(serie);
    if (!previousByKey.has(key)) {
      previousByKey.set(key, serie);
    }
  }

  const series = visibleConcreteSeries.map((cs) => {
    const definition = definitions[cs.definitionIndex];
    const alphaId = includeAlphaIds
      ? alphabetIds[cs.definitionIndex]
      : undefined;

    let displayName: string[];

    const names = cs.name.slice(0);
    if (cs.definition.displayName) {
      names.splice(0, 1, cs.definition.displayName);
    }
    if (alphaId) {
      displayName = [`(${alphaId}) ${names[0]}`, ...names.slice(1)];
    } else {
      displayName = names;
    }

    const counts = cs.data.map((d) => d.count);
    const summaryValues = getSummaryValues(cs);
    const metrics = {
      sum: sum(summaryValues),
      average: round(average(summaryValues), 2),
      min: min(counts),
      max: max(counts),
      count: cs.data.find((item) => !!item.total_count)?.total_count,
    };

    const eventName =
      definition?.type === 'formula'
        ? definition.displayName || definition.formula || 'Formula'
        : definition?.name || cs.context.event || 'unknown';

    const previousSerie = previousByKey.get(periodKey(cs));

    return {
      id: slug(cs.id),
      names: displayName,
      event: {
        id: definition?.id,
        name: eventName,
        breakdowns: cs.context.breakdowns,
      },
      metrics: {
        ...metrics,
        ...(previousSerie
          ? {
              previous: {
                sum: getPreviousMetric(
                  metrics.sum,
                  sum(getSummaryValues(previousSerie))
                ),
                average: getPreviousMetric(
                  metrics.average,
                  round(average(getSummaryValues(previousSerie)), 2)
                ),
                min: getPreviousMetric(
                  metrics.min,
                  min(previousSerie.data.map((d) => d.count))
                ),
                max: getPreviousMetric(
                  metrics.max,
                  max(previousSerie.data.map((d) => d.count))
                ),
                count: getPreviousMetric(
                  metrics.count ?? 0,
                  previousSerie.data.find((item) => !!item.total_count)
                    ?.total_count ?? null
                ),
              },
            }
          : {}),
      },
      // The key is OMITTED rather than set to `undefined` when there is no
      // previous point. superjson records one metadata entry per `undefined`,
      // each carrying its full path string, so a 12-month three-breakdown
      // chart spent ~77 MB and several seconds encoding 1.69 M entries whose
      // entire content was "this field is undefined". Reading
      // `data[i].previous` still yields `undefined` either way, and superjson
      // already erased the key over the wire, so no consumer can tell.
      data: cs.data.map((item, index) => {
        const previousPoint = previousSerie?.data[index];
        if (!previousPoint) {
          return { date: item.date, count: item.count };
        }
        return {
          date: item.date,
          count: item.count,
          previous: getPreviousMetric(item.count, previousPoint.count ?? null),
        };
      }),
    };
  });

  series.sort((a, b) => b.metrics.sum - a.metrics.sum);

  // Calculate global metrics (excluding hidden series)
  const allValues = visibleConcreteSeries.flatMap((cs) =>
    cs.data.map((d) => d.count)
  );
  const allSummaryValues = visibleConcreteSeries.flatMap(getSummaryValues);
  // A rate counts once per point here, so it weighs as much as other series.
  const allAverageValues = visibleConcreteSeries.flatMap((cs) => {
    const rate = getPeriodRate(cs);
    return cs.data.map((point) => rate ?? point.count);
  });
  const globalMetrics = {
    sum: sum(allSummaryValues),
    average: round(average(allAverageValues), 2),
    min: min(allValues),
    max: max(allValues),
    count: undefined as number | undefined,
  };

  return {
    series: limit ? series.slice(0, limit) : series,
    metrics: globalMetrics,
  };
}
