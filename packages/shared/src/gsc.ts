// Recombine GSC buckets without giving a quiet day the weight of a busy one.
// Keep CTR as a fraction and round only at the API or display boundary.
export function summarizeGsc(
  rows: readonly { clicks: number; impressions: number; position: number }[]
) {
  let clicks = 0;
  let impressions = 0;
  let positionSum = 0;
  for (const row of rows) {
    clicks += row.clicks;
    impressions += row.impressions;
    positionSum += row.position * row.impressions;
  }
  return {
    clicks,
    impressions,
    ctr: impressions ? clicks / impressions : 0,
    position: impressions ? positionSum / impressions : 0,
  };
}
