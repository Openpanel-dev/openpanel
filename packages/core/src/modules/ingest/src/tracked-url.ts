// Analytics only reads the origin, path and attribution parameters of a URL.
// These helpers drop the rest (fragments, userinfo, parameters such as reset
// tokens or OAuth codes) before an event is queued, again in the worker for
// messages queued before, and in the importers. All of them are idempotent.

import {
  decodeSerializedBuffer,
  isSerializedBuffer,
  parseSearchParams,
} from '@openpanel/shared';
import {
  DROPPED_QUERY_PARAM_NAMES,
  DROPPED_QUERY_PARAM_PREFIXES,
  DROPPED_QUERY_PARAM_WORDS,
  KEPT_QUERY_PARAM_NAMES,
  KEPT_QUERY_PARAM_PREFIX,
} from '../ingest.constants';

const DROPPED_WORDS = new Set<string>(DROPPED_QUERY_PARAM_WORDS);
const DROPPED_NAMES = new Set<string>(DROPPED_QUERY_PARAM_NAMES);
const KEPT_NAMES = new Set<string>(KEPT_QUERY_PARAM_NAMES);

const NAME_SEPARATORS = /[_\-.\s[\]]+/g;
const NAME_WORD_BOUNDARY = /[_\-.\s[\]]+|(?<=[a-z0-9])(?=[A-Z])/;
// Through the last `@` of the authority, with or without a scheme.
const USERINFO = /^(\s*(?:[a-z][a-z0-9+.-]*:)?\/\/)[^/?#]*@/i;
const QUERY_OR_FRAGMENT = /[?#]/;
const JWT_VALUE = /^eyJ[\w-]*\.[\w-]+\.[\w-]*$/;
const WHITESPACE = /\s/;

const PAGE_URL_PROPERTIES = ['__path', 'path'];
const REFERRER_PROPERTIES = ['__referrer', 'referrer'];
const LINK_OUT_EVENT = 'link_out';
const LINK_OUT_URL_PROPERTY = 'href';

// Plain string checks rather than a regex, so a long crafted value cannot
// make the match backtrack.
function isEmailAddress(value: string): boolean {
  const at = value.indexOf('@');
  if (at < 1 || value.indexOf('@', at + 1) !== -1 || WHITESPACE.test(value)) {
    return false;
  }
  return value.slice(at + 2, -1).includes('.');
}

function isKeptQueryParam(lowered: string): boolean {
  return KEPT_NAMES.has(lowered) || lowered.startsWith(KEPT_QUERY_PARAM_PREFIX);
}

function isDroppedName(name: string): boolean {
  const lowered = name.toLowerCase();
  if (DROPPED_NAMES.has(lowered)) {
    return true;
  }
  const joined = lowered.replace(NAME_SEPARATORS, '');
  if (DROPPED_WORDS.has(joined)) {
    return true;
  }
  if (
    DROPPED_QUERY_PARAM_PREFIXES.some((prefix) => joined.startsWith(prefix))
  ) {
    return true;
  }
  return name
    .split(NAME_WORD_BOUNDARY)
    .some((word) => DROPPED_WORDS.has(word.toLowerCase()));
}

function isDroppedValue(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return JWT_VALUE.test(trimmed) || isEmailAddress(trimmed);
}

/**
 * Whether a query parameter is left out of what is stored: its name is in the
 * dropped lists, or its value is a JWT or an email address. Attribution
 * parameters (utm_*, ref, click ids) are always kept.
 */
export function isDroppedQueryParam(name: string, value?: unknown): boolean {
  if (isKeptQueryParam(name.toLowerCase())) {
    return false;
  }
  return isDroppedName(name) || isDroppedValue(value);
}

function sanitizeQueryString(query: string): string {
  return query
    .split('&')
    .filter((param) => {
      if (param === '') {
        return false;
      }
      // Decoded as the worker decodes it, so a malformed escape cannot hide
      // a name or value from the check and reappear once parsed.
      // The `&` keeps a literal leading `?` in the name, as the worker sees it.
      const [entry] = new URLSearchParams(`&${param}`);
      const [name, value] = entry ?? [param, ''];
      return !isDroppedQueryParam(name, value);
    })
    .join('&');
}

/**
 * The page URL without its fragment, userinfo and dropped query parameters.
 * Works on absolute URLs, paths and named routes alike, and leaves every other
 * byte as it was.
 */
export function sanitizeTrackedUrl(url: string): string {
  if (!(url.includes('?') || url.includes('#') || url.includes('@'))) {
    return url;
  }

  const hashIndex = url.indexOf('#');
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);

  const queryIndex = beforeHash.indexOf('?');
  const base = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query =
    queryIndex === -1
      ? ''
      : sanitizeQueryString(beforeHash.slice(queryIndex + 1));

  return `${base.replace(USERINFO, '$1')}${query ? `?${query}` : ''}`;
}

/**
 * An external URL (referrer, outgoing link) cut to its origin and path. Cut as
 * text rather than rebuilt, so a stored value keeps its exact form.
 */
export function toOriginAndPath(url: string): string {
  // Rows read back from ClickHouse or an older queue may hold null.
  if (!url) {
    return '';
  }
  const queryOrFragment = url.search(QUERY_OR_FRAGMENT);
  const originAndPath =
    queryOrFragment === -1 ? url : url.slice(0, queryOrFragment);
  return originAndPath.replace(USERINFO, '$1');
}

/**
 * A stored referrer name: an unrecognised referrer's name is its URL, which is
 * cut like a referrer. A label (`Google`, a utm_source such as `summer?email`)
 * is kept as it is.
 */
export function sanitizeReferrerName(name: string): string {
  if (!name) {
    return '';
  }
  return name.includes('://') ? toOriginAndPath(name) : name;
}

export function sanitizeQueryRecord<T>(
  query: Record<string, T>
): Record<string, T> {
  const sanitized: Record<string, T> = {};
  for (const [name, value] of Object.entries(query)) {
    if (!isDroppedQueryParam(name, value)) {
      sanitized[name] = value;
    }
  }
  return sanitized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A URL property as text. A Node Buffer serialized to JSON is decoded here,
 * as `toDots` would decode it later, so it cannot skip the rules.
 */
function urlText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (isRecord(value) && isSerializedBuffer(value)) {
    return decodeSerializedBuffer(value);
  }
  return undefined;
}

/**
 * The event's properties with every URL the SDKs put in them sanitized: the
 * page URL, the referrer, a client-sent `__query`, and the target of an
 * outgoing link. A client-sent `__hash` is dropped. Other properties are left
 * alone.
 */
export function sanitizeTrackedProperties<
  T extends Record<string, unknown> | null | undefined,
>(eventName: string, properties: T): T {
  if (!properties) {
    return properties;
  }

  const sanitized: Record<string, unknown> = { ...properties };
  for (const key of PAGE_URL_PROPERTIES) {
    const value = urlText(sanitized[key]);
    if (value !== undefined) {
      sanitized[key] = sanitizeTrackedUrl(value);
    }
  }
  for (const key of REFERRER_PROPERTIES) {
    const value = urlText(sanitized[key]);
    if (value !== undefined) {
      sanitized[key] = toOriginAndPath(value);
    }
  }
  // `__query` as text (or a serialized Buffer of it) becomes the record the
  // worker merges, so a dropped parameter cannot ride through inside one
  // opaque value.
  const queryText = urlText(sanitized.__query);
  const query =
    queryText === undefined
      ? sanitized.__query
      : parseSearchParams(new URLSearchParams(queryText));
  if (isRecord(query)) {
    sanitized.__query = sanitizeQueryRecord(query);
  } else if (queryText !== undefined) {
    sanitized.__query = undefined;
  }
  if ('__hash' in sanitized) {
    sanitized.__hash = undefined;
  }
  const href = urlText(sanitized[LINK_OUT_URL_PROPERTY]);
  if (eventName === LINK_OUT_EVENT && href !== undefined) {
    sanitized[LINK_OUT_URL_PROPERTY] = toOriginAndPath(href);
  }
  return sanitized as T;
}
