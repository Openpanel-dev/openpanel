/** jsonata throws plain objects carrying `message` and, for syntax errors, `position`. */
export function describeExpressionError(error: unknown): string {
  if (typeof error !== 'object' || error === null) {
    return String(error);
  }
  const message =
    'message' in error && typeof error.message === 'string'
      ? error.message
      : String(error);
  const hasPosition = 'position' in error && typeof error.position === 'number';
  return hasPosition ? `${message} (at character ${error.position})` : message;
}
