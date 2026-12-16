// ClickHouse `FixedString(N)` pads short values with NUL bytes, so a row with no
// geo comes back as "\u0000\u0000" instead of an empty string.

const PADDING = '\u0000';

export function stripFixedStringPadding(value: string): string {
  // Runs per row and label, and almost none are padded.
  if (!value.endsWith(PADDING)) {
    return value;
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the padding IS a control character
  return value.replace(/\u0000+$/, '');
}
