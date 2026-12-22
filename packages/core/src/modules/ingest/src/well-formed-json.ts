// JSON.stringify escapes only a LONE surrogate as `\udXXX` (a full pair is
// written raw), so this prefix is a cheap test; a false hit costs one more pass.
const LONE_SURROGATE_ESCAPE_PREFIX = '\\ud';

function wellFormedReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'string') {
    return value.toWellFormed();
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    // Null prototype, so an own `__proto__` key stays a plain property.
    const cleaned: Record<string, unknown> = Object.create(null);
    for (const [key, nested] of Object.entries(value)) {
      const wellFormedKey = key.toWellFormed();
      // Two keys cannot share a name: a key already well formed wins, and
      // among cleaned keys the first one does.
      const wasCleaned = wellFormedKey !== key;
      const isTaken =
        Object.hasOwn(value, wellFormedKey) ||
        Object.hasOwn(cleaned, wellFormedKey);
      if (!(wasCleaned && isTaken)) {
        cleaned[wellFormedKey] = nested;
      }
    }
    return cleaned;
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
