import { describe, expect, it } from 'bun:test';
import { isRowDataError } from './insert-errors';

const withCode = (message: string, code: unknown) =>
  Object.assign(new Error(message), { code });

describe('isRowDataError', () => {
  it('is true for rows ClickHouse cannot parse', () => {
    expect(isRowDataError(withCode('Cannot parse escape sequence', '25'))).toBe(
      true
    );
    expect(
      isRowDataError(new Error('Code: 117. DB::Exception: Incorrect data'))
    ).toBe(true);
  });

  it('is false for an unreachable or overloaded server', () => {
    expect(isRowDataError(withCode('socket hang up', 'ECONNRESET'))).toBe(
      false
    );
    expect(isRowDataError(withCode('Too many parts', '252'))).toBe(false);
    expect(isRowDataError(withCode('Memory limit exceeded', '241'))).toBe(
      false
    );
    expect(isRowDataError('25')).toBe(false);
  });
});
