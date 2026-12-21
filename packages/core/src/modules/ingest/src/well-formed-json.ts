// JSON.stringify escapes only a LONE surrogate as `\udXXX` (a full pair is
// written raw), so this prefix is a cheap test; a false hit costs one more pass.
const LONE_SURROGATE_ESCAPE_PREFIX = '\\ud';

function wellFormedReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'string') {
    return value.toWellFormed();
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value).map(
      ([key, nested]) => [key.toWellFormed(), nested] as const
    );
    return Object.fromEntries(entries);
  }
  return value;
}

/**
 * JSON with every lone surrogate replaced by U+FFFD. ClickHouse rejects a
 * whole JSONEachRow insert over one, which stalls the event buffer.
 */
export function stringifyWellFormed(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (!serialized.includes(LONE_SURROGATE_ESCAPE_PREFIX)) {
    return serialized;
  }
  return JSON.stringify(value, wellFormedReplacer);
}
