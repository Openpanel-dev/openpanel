// Tracked URLs routinely carry credentials: password-reset and magic-link
// tokens, OAuth codes, `#access_token=` from implicit flows, checkout session
// ids. These helpers strip them before an event is queued, again in the worker
// for messages queued before, and in the importers. All of them are idempotent.

import {
  decodeSerializedBuffer,
  isSerializedBuffer,
  parseSearchParams,
} from '@openpanel/shared';
import {
  SECRET_QUERY_PARAM_NAMES,
  SECRET_QUERY_PARAM_WORDS,
} from '../ingest.constants';

const SECRET_WORDS = new Set<string>(SECRET_QUERY_PARAM_WORDS);
const SECRET_NAMES = new Set<string>(SECRET_QUERY_PARAM_NAMES);

const NAME_SEPARATORS = /[_\-.\s[\]]+/g;
const NAME_WORD_BOUNDARY = /[_\-.\s[\]]+|(?<=[a-z0-9])(?=[A-Z])/;
const PLUS_AS_SPACE = /\+/g;
// Through the last `@` of the authority, with or without a scheme.
const USERINFO = /^(\s*(?:[a-z][a-z0-9+.-]*:)?\/\/)[^/?#]*@/i;
const FRAGMENT_PARAMETERS = /[=&]/;
const QUERY_OR_FRAGMENT = /[?#]/;

const PAGE_URL_PROPERTIES = ['__path', 'path'];
const REFERRER_PROPERTIES = ['__referrer', 'referrer'];
const LINK_OUT_EVENT = 'link_out';
const LINK_OUT_URL_PROPERTY = 'href';

function decodeName(rawName: string): string {
  try {
    return decodeURIComponent(rawName.replace(PLUS_AS_SPACE, ' '));
  } catch {
    return rawName;
  }
}

export function isSecretQueryParam(name: string): boolean {
  const lowered = name.toLowerCase();
  if (SECRET_NAMES.has(lowered)) {
    return true;
  }
  if (SECRET_WORDS.has(lowered.replace(NAME_SEPARATORS, ''))) {
    return true;
  }
  return name
    .split(NAME_WORD_BOUNDARY)
    .some((word) => SECRET_WORDS.has(word.toLowerCase()));
}

function sanitizeQueryString(query: string): string {
  return query
    .split('&')
    .filter((param) => {
      if (param === '') {
        return false;
      }
      const equalsIndex = param.indexOf('=');
      const rawName = equalsIndex === -1 ? param : param.slice(0, equalsIndex);
      return !isSecretQueryParam(decodeName(rawName));
    })
    .join('&');
}

/**
 * A plain anchor (`#pricing`) or a hash route (`#/settings`) stays; anything
 * that carries parameters (`#access_token=…`, `#/cb?code=…`) is cut back to
 * the route, or dropped.
 */
export function sanitizeUrlFragment(fragment: string): string {
  const route = fragment.split('?')[0] ?? '';
  if (route === '#' || FRAGMENT_PARAMETERS.test(route)) {
    return '';
  }
  return route;
}

/**
 * The page URL without secret query parameters, parameter-carrying fragments
 * and userinfo. Works on absolute URLs, paths and named routes alike, and
 * leaves every other byte as it was.
 */
export function sanitizeTrackedUrl(url: string): string {
  if (!(url.includes('?') || url.includes('#') || url.includes('@'))) {
    return url;
  }

  const hashIndex = url.indexOf('#');
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const fragment =
    hashIndex === -1 ? '' : sanitizeUrlFragment(url.slice(hashIndex));

  const queryIndex = beforeHash.indexOf('?');
  const base = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query =
    queryIndex === -1
      ? ''
      : sanitizeQueryString(beforeHash.slice(queryIndex + 1));

  return `${base.replace(USERINFO, '$1')}${query ? `?${query}` : ''}${fragment}`;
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
    if (!isSecretQueryParam(name)) {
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
 * page URL, the referrer, a client-sent `__query` / `__hash`, and the target of
 * an outgoing link. Other properties are left alone.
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
  // worker merges, so a secret cannot ride through as one opaque value.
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
  const hash = urlText(sanitized.__hash);
  if (hash !== undefined) {
    sanitized.__hash = sanitizeUrlFragment(hash) || undefined;
  }
  const href = urlText(sanitized[LINK_OUT_URL_PROPERTY]);
  if (eventName === LINK_OUT_EVENT && href !== undefined) {
    sanitized[LINK_OUT_URL_PROPERTY] = toOriginAndPath(href);
  }
  return sanitized as T;
}
