/**
 * ClickHouse codes that mean the rows themselves were rejected: retrying the
 * same block can never succeed, so the bad row has to be found and set aside.
 */
const ROW_DATA_ERROR_CODES = new Set([
  6, // CANNOT_PARSE_TEXT
  25, // CANNOT_PARSE_ESCAPE_SEQUENCE
  26, // CANNOT_PARSE_QUOTED_STRING
  27, // CANNOT_PARSE_INPUT_ASSERTION_FAILED
  33, // CANNOT_READ_ALL_DATA
  38, // CANNOT_PARSE_DATE
  41, // CANNOT_PARSE_DATETIME
  53, // TYPE_MISMATCH
  69, // ARGUMENT_OUT_OF_BOUND
  70, // CANNOT_CONVERT_TYPE
  72, // CANNOT_PARSE_NUMBER
  117, // INCORRECT_DATA
  131, // TOO_LARGE_STRING_SIZE
  321, // VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE
  349, // CANNOT_INSERT_NULL_IN_ORDINARY_COLUMN
]);

const SERVER_ERROR_CODE = /^Code:\s*(\d+)/;

function clickhouseErrorCode(error: unknown): number | null {
  if (!(error instanceof Error)) {
    return null;
  }
  const { code } = error as { code?: unknown };
  if (typeof code === 'number') {
    return code;
  }
  if (typeof code === 'string' && /^\d+$/.test(code)) {
    return Number(code);
  }
  const fromMessage = SERVER_ERROR_CODE.exec(error.message)?.[1];
  return fromMessage ? Number(fromMessage) : null;
}

/** True when ClickHouse refused the rows, not when it could not be reached. */
export function isRowDataError(error: unknown): boolean {
  const code = clickhouseErrorCode(error);
  return code !== null && ROW_DATA_ERROR_CODES.has(code);
}
