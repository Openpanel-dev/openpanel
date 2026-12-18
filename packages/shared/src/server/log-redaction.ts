// The one redaction both pino loggers (@openpanel/core and @openpanel/db) run
// every line through. It is a backstop: call sites log allowlisted fields, never
// whole payloads, so this only has to catch what slips through by name or sits
// inside text (a URL in an error message, a query string in a log message).

// Lowercased substring match, so 'token' covers accessToken, refresh_token, etc.
export const SENSITIVE_KEY_PATTERNS = [
  'password',
  'passwd',
  'pwd',
  'token',
  'secret',
  'authorization',
  'apikey',
  'accesskey',
  'privatekey',
  'serviceaccount',
  'cookie',
  'bearer',
  'credential',
  'salt',
  'signature',
  'ip',
  'email',
  'firstname',
  'lastname',
  'surname',
] as const;

// Too broad as log field names (an error's `code`, a `sessionId`), but in a
// URL these carry OAuth codes, session ids and API keys.
const SENSITIVE_URL_PARAM_PATTERNS = [
  ...SENSITIVE_KEY_PATTERNS,
  'code',
  'session',
  'auth',
  'key',
  'otp',
  'nonce',
] as const;

export const REDACTED = '[REDACTED]';

const MAX_REDACT_DEPTH = 5;

// Error properties worth a log line. Anything else a library hangs on an error
// (ioredis puts the command's arguments, i.e. the payload, on `command.args`)
// is dropped.
const LOGGED_ERROR_FIELDS = [
  'name',
  'message',
  'stack',
  'code',
  'type',
  'status',
  'statusCode',
  'cause',
] as const;

// A `name=value` pair after `?`, `&` or `#`, wherever it sits in a text. The
// value runs to the next `&`: a `;` may belong to it (`password=a;b`).
const URL_PARAM_PATTERN = /([?&#])([^=&#?;\s"'<>]+)=([^&#\s"'<>]*)/g;
// Matrix parameters (`/x;token=a;b=c`), which only a `;` delimits.
const MATRIX_PARAM_PATTERN = /(;)([^=&#?;\s"'<>]+)=([^&#;\s"'<>]*)/g;
// The userinfo of a URL's authority (`https://user:pass@host`), through its
// last `@`; an `@` in the path or query is left alone.
const URL_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#"'<>]*@/gi;
const PLUS_AS_SPACE = /\+/g;

export function isSensitiveKey(key: string): boolean {
  const lowered = key.toLowerCase();
  return SENSITIVE_KEY_PATTERNS.some((pattern) => lowered.includes(pattern));
}

function isSensitiveUrlParam(rawName: string): boolean {
  let name = rawName;
  try {
    name = decodeURIComponent(rawName.replace(PLUS_AS_SPACE, ' '));
  } catch {
    // Malformed percent-encoding: match on the raw name instead.
  }
  const lowered = name.toLowerCase();
  return SENSITIVE_URL_PARAM_PATTERNS.some((pattern) =>
    lowered.includes(pattern)
  );
}

function redactParam(match: string, separator: string, name: string): string {
  return isSensitiveUrlParam(name) ? `${separator}${name}=${REDACTED}` : match;
}

/**
 * Replaces the value of every sensitive query or fragment parameter in a text,
 * which may be a URL or a message with URLs in it, and URL userinfo.
 * Everything else, encoding included, is left as it was.
 */
export function redactUrlCredentials(text: string): string {
  let redacted = text;
  if (redacted.includes('@')) {
    redacted = redacted.replace(URL_USERINFO_PATTERN, `$1${REDACTED}@`);
  }
  if (redacted.includes('=')) {
    redacted = redacted
      .replace(URL_PARAM_PATTERN, redactParam)
      .replace(MATRIX_PARAM_PATTERN, redactParam);
  }
  return redacted;
}

const PROFILE_ID_SEGMENT = /^(\/manage\/projects\/[^/]+\/profiles\/)[^/]+/;

/** A profile id can be an email address, so the path that names one is cut. */
export function redactPath(path: string): string {
  return path.replace(PROFILE_ID_SEGMENT, `$1${REDACTED}`);
}

function redactError(error: Error, depth: number): Record<string, unknown> {
  const fields = error as unknown as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const field of LOGGED_ERROR_FIELDS) {
    if (fields[field] !== undefined) {
      result[field] = redactSensitive(fields[field], depth + 1);
    }
  }
  return result;
}

export function redactSensitive(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return redactUrlCredentials(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  // Past the depth limit an object is dropped, not passed through: unredacted
  // payloads are what this exists to stop.
  if (depth >= MAX_REDACT_DEPTH) {
    return REDACTED;
  }
  if (value instanceof Error) {
    return redactError(value, depth);
  }
  if (value instanceof Date) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, depth + 1));
  }

  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    result[key] = isSensitiveKey(key)
      ? REDACTED
      : redactSensitive(item, depth + 1);
  }
  return result;
}

/**
 * The message pino would take from the merge object's error when the call
 * passes none: any `err.message` string, unless the object has its own `msg`.
 */
function errorMessage(mergeObject: unknown): string | undefined {
  if (mergeObject instanceof Error) {
    return mergeObject.message;
  }
  if (mergeObject === null || typeof mergeObject !== 'object') {
    return undefined;
  }
  const { err, msg } = mergeObject as { err?: unknown; msg?: unknown };
  if (msg !== undefined || err === null || typeof err !== 'object') {
    return undefined;
  }
  const { message } = err as { message?: unknown };
  return typeof message === 'string' ? message : undefined;
}

/**
 * For pino's `hooks.logMethod`: the message and its interpolation arguments,
 * which pino formats into `msg` outside `formatters.log`. A call with an error
 * and no message gets the error's redacted message, which pino would otherwise
 * copy in raw.
 */
export function redactLogArguments(args: unknown[]): unknown[] {
  const [first, ...rest] = args;
  if (typeof first === 'string') {
    return [
      redactUrlCredentials(first),
      ...rest.map((arg) => redactSensitive(arg)),
    ];
  }
  const [message, ...interpolation] = rest;
  if (typeof message === 'string') {
    return [
      first,
      redactUrlCredentials(message),
      ...interpolation.map((arg) => redactSensitive(arg)),
    ];
  }
  const derived = errorMessage(first);
  return derived === undefined ? args : [first, redactUrlCredentials(derived)];
}
