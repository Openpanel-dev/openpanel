// Nothing reachable from here may import a `node:*` builtin or `./server`: this is a browser bundle's entrypoint too.
// Enforced by the `shared-root-stays-isomorphic` cruiser rule.
export {
  DateTime,
  getChartPrevStartEndDate,
  getTime,
  resolveDateRange,
} from './date';
export { summarizeGsc } from './gsc';
export { generateId, generateSecureId, shortId } from './id';
export { getSafeJson, getSuperJson, setSuperJson } from './json';
export { average, ifNaN, max, min, round, sum } from './math';
export {
  decodeSerializedBuffer,
  deepMergeObjects,
  isReservedPropertyKey,
  isSerializedBuffer,
  MAX_PROPERTY_DEPTH,
  RESERVED_PROPERTY_KEYS,
  strip,
  TO_DOTS_MAX_KEYS,
  TO_DOTS_MAX_KEYS_PER_OBJECT,
  toDots,
  toObject,
  withoutReservedPropertyKeys,
} from './object';
export { slug } from './slug';
export {
  stripLeadingAndTrailingSlashes,
  stripTrailingSlash,
} from './string';
export { type TryCatchResult, tryCatch } from './try-catch';
export { isSameDomain, parsePath, parseSearchParams } from './url';
