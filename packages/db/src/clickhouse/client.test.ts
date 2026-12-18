import { afterEach, expect, spyOn, test } from 'bun:test';
import { CustomLogger, clickhouseLogger, markPersonalData } from './client';
import { PERSONAL_DATA_QUERY_SETTINGS } from './sql';

const PERSON = 'person@example.test';
const error = spyOn(clickhouseLogger, 'error').mockReturnValue(undefined);

afterEach(() => error.mockClear());

function logFailure(clickhouse_settings: { log_comment?: string }): string {
  const err = Object.assign(new Error(`Cannot parse '${PERSON}'`), {
    code: '27',
    type: 'CANNOT_PARSE_INPUT_ASSERTION_FAILED',
  });
  new CustomLogger().error({
    module: 'Connection',
    message: 'Query: HTTP request error.',
    err,
    args: { query_id: markPersonalData({ clickhouse_settings }).query_id },
  });
  const [details] = error.mock.calls[0] as unknown as [
    { err?: Error; errorCode?: string },
  ];
  return `${details.err?.message} ${details.errorCode}`;
}

test('a failed query with personal data is logged without its message', () => {
  expect(logFailure(PERSONAL_DATA_QUERY_SETTINGS)).toBe('undefined 27');
});

test('any other failed query keeps its message', () => {
  expect(logFailure({})).toContain(PERSON);
});
