import type {
  IChartEventFilter,
  IChartEventFilterValue,
} from '@openpanel/core/modules/report/report.constants';
import { useState } from 'react';
import {
  getNumericFilterField,
  parseNumericFilterInput,
  toNumericFilterInput,
} from './numeric-filter';
import { ComboboxAdvanced } from '@/components/ui/combobox-advanced';
import { InputEnter } from '@/components/ui/input-enter';

interface NumericFilterValueProps {
  filter: IChartEventFilter;
  /** Known values of the property, as stored. */
  suggestions: string[];
  onChange: (value: IChartEventFilterValue[]) => void;
  immediate?: boolean;
}

/** Value control for a numeric field; converts between stored and shown units. */
export function NumericFilterValue({
  filter,
  suggestions,
  onChange,
  immediate,
}: NumericFilterValueProps) {
  const [error, setError] = useState<string>();
  const unit = getNumericFilterField(filter)?.unit;
  const isMultiValue = filter.operator === 'is' || filter.operator === 'isNot';

  const commit = (inputs: string[]) => {
    const entered = inputs.filter((input) => input.trim() !== '');
    const stored = entered.map((input) => parseNumericFilterInput(input, unit));
    const valid = stored.filter((value) => value !== null);
    if (valid.length !== entered.length) {
      setError('Not a valid number');
      return;
    }
    setError(undefined);
    // The overview drops a filter whose empty value is set to empty again.
    if (valid.length > 0 || filter.value.length > 0) {
      onChange(valid);
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        {isMultiValue ? (
          <ComboboxAdvanced
            className="w-full min-w-0 flex-1"
            items={suggestions.map((suggestion) => {
              const shown = toNumericFilterInput(suggestion, unit);
              return { value: shown, label: shown };
            })}
            onChange={commit}
            placeholder="Select..."
            size="sm"
            value={filter.value.map((value) =>
              toNumericFilterInput(value, unit)
            )}
          />
        ) : (
          <InputEnter
            aria-label={unit ? `Value in ${unit.label}` : 'Value'}
            error={error}
            immediate={immediate}
            inputMode="decimal"
            onChangeValue={(input) => commit([input])}
            size="sm"
            value={toNumericFilterInput(filter.value[0], unit)}
          />
        )}
        {unit && (
          <span className="shrink-0 text-muted-foreground text-xs">
            {unit.label}
          </span>
        )}
      </div>
      {error && <p className="text-destructive text-xs">{error}</p>}
    </div>
  );
}
