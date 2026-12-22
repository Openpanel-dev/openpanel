// Keys that would change an object's shape rather than hold data.
const RESERVED_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Why `input` is not a plain data tree, or `null` when it is.
 *
 * Walks iteratively and remembers what it has seen, because the transformer
 * restores shared and circular references.
 */
export function findNonPlainInput(input: unknown): string | null {
  const pending: unknown[] = [input];
  const seen = new WeakSet<object>();

  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null || value instanceof Date) {
      continue;
    }
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);

    if (!(Array.isArray(value) || isPlainObject(value))) {
      return 'Input may only contain plain objects, arrays and dates';
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === 'string' && RESERVED_KEYS.has(key)) {
        return `Input may not contain the key "${key}"`;
      }
      pending.push((value as Record<PropertyKey, unknown>)[key]);
    }
  }

  return null;
}
