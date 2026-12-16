import {
  getOperatorsForType,
  type IChartEventFilter,
  type IChartEventFilterOperator,
  type IChartEventFilterValue,
} from '@openpanel/core/modules/report/report.constants';

interface NumericFilterUnit {
  /** Shown next to the value input. */
  label: string;
  /** Appended to a value in a filter pill. */
  suffix: string;
  /** How many stored units one entered unit is. */
  storedPerUnit: number;
}

interface NumericFilterField {
  unit?: NumericFilterUnit;
}

const MS_PER_SECOND = 1000;

const SECONDS: NumericFilterUnit = {
  label: 'seconds',
  suffix: 's',
  storedPerUnit: MS_PER_SECOND,
};
const CENTS: NumericFilterUnit = {
  label: 'cents',
  suffix: ' cents',
  storedPerUnit: 1,
};

export const INVALID_NUMBER_MESSAGE = 'Not a valid number';

/** Filter fields backed by a numeric ClickHouse column, not a text property. */
const NUMERIC_FILTER_FIELDS = new Map<string, NumericFilterField>([
  ['duration', { unit: SECONDS }],
  ['revenue', { unit: CENTS }],
  ['session.duration', { unit: SECONDS }],
  ['session.revenue', { unit: CENTS }],
  ['session.event_count', {}],
  ['session.screen_view_count', {}],
]);

/** The null checks compare with '', which ClickHouse rejects on these columns. */
export const NUMERIC_FILTER_OPERATORS: readonly IChartEventFilterOperator[] =
  getOperatorsForType('number').filter(
    (operator) => operator !== 'isNull' && operator !== 'isNotNull'
  );

/**
 * The numeric field a filter is on. A report filter saved with a date or
 * boolean type keeps that type's editor: its value is not a number.
 */
export function getNumericFilterField(
  filter: Pick<IChartEventFilter, 'name' | 'type'>
): NumericFilterField | undefined {
  const isNumericType =
    !filter.type || filter.type === 'string' || filter.type === 'number';
  return isNumericType ? NUMERIC_FILTER_FIELDS.get(filter.name) : undefined;
}

/** The stored value in the unit people read and enter; other text unchanged. */
export function toNumericFilterInput(
  value: IChartEventFilterValue | undefined,
  unit?: NumericFilterUnit
): string {
  const text = value == null ? '' : String(value).trim();
  const stored = Number(text);
  if (!(unit && text) || Number.isNaN(stored)) {
    return text;
  }
  return String(stored / unit.storedPerUnit);
}

/** What to store for an entered number, or null when it is not one. */
export function parseNumericFilterInput(
  input: string,
  unit?: NumericFilterUnit
): string | null {
  const text = input.trim();
  const entered = Number(text);
  if (!(text && Number.isFinite(entered))) {
    return null;
  }
  if (!unit || unit.storedPerUnit === 1) {
    return String(entered);
  }
  const stored = Math.round(entered * unit.storedPerUnit);
  return Number.isFinite(stored) ? String(stored) : null;
}

/** What to store for a whole edit, or null when any entry is not a number. */
export function parseNumericFilterInputs(
  inputs: string[],
  unit?: NumericFilterUnit
): string[] | null {
  const entered = inputs.filter((input) => input.trim() !== '');
  const stored = entered
    .map((input) => parseNumericFilterInput(input, unit))
    .filter((value) => value !== null);
  return stored.length === entered.length ? stored : null;
}

/** A filter's values as a pill shows them. */
export function formatFilterValues(
  filter: Pick<IChartEventFilter, 'name' | 'type' | 'value'> & {
    operator: IChartEventFilterOperator;
  }
): string {
  const values = filter.value.filter(
    (value) => value !== null && value !== undefined && value !== ''
  );
  const unit = NUMERIC_FILTER_OPERATORS.includes(filter.operator)
    ? getNumericFilterField(filter)?.unit
    : undefined;
  return values
    .map((value) =>
      unit && !Number.isNaN(Number(value))
        ? `${toNumericFilterInput(value, unit)}${unit.suffix}`
        : String(value)
    )
    .join(', ');
}
