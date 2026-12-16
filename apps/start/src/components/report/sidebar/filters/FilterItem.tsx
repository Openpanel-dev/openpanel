import type {
  IChartEvent,
  IChartEventFilter,
  IChartEventFilterOperator,
  IChartEventFilterValue,
  IChartFilterValueType,
} from '@openpanel/core/modules/report/report.constants';
import { getOperatorsForType } from '@openpanel/core/modules/report/report.constants';
import { FilterIcon, XIcon } from 'lucide-react';
import { useId } from 'react';
import { changeEvent } from '../../reportSlice';
import {
  getNumericFilterField,
  NUMERIC_FILTER_OPERATORS,
} from './numeric-filter';
import { NumericFilterValue } from './numeric-filter-value';
import { FilterOperatorSelect } from '@/components/report/sidebar/filters/FilterOperatorSelect';
import { FilterTypeSelect } from '@/components/report/sidebar/filters/FilterTypeSelect';
import { FILTER_CARD_CLASS } from '@/components/report/sidebar/sidebar-section';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { ComboboxAdvanced } from '@/components/ui/combobox-advanced';
import { ComboboxEvents } from '@/components/ui/combobox-events';
import { InputEnter } from '@/components/ui/input-enter';
import { RenderDots } from '@/components/ui/RenderDots';
import { useAppParams } from '@/hooks/use-app-params';
import { useEventNames } from '@/hooks/use-event-names';
import { usePropertyValues } from '@/hooks/use-property-values';
import { useDispatch } from '@/redux';
import { cn } from '@/utils/cn';

// Client-side sanity check: can this raw value possibly match the chosen cast
// type? Mirrors the SQL casts in
// packages/core/src/modules/chart/src/filter-cast.ts. Returns an error
// message to show inline, or undefined when valid (or empty / untyped).
function validateFilterValue(
  value: string,
  type: IChartFilterValueType | undefined
): string | undefined {
  if (!value) {
    return undefined;
  }
  switch (type) {
    case 'number':
      return Number.isFinite(Number(value)) ? undefined : 'Not a valid number';
    case 'date':
    case 'datetime':
      return Number.isNaN(Date.parse(value)) ? 'Not a valid date' : undefined;
    case 'boolean':
      return value === 'true' || value === 'false'
        ? undefined
        : 'Use "true" or "false"';
    default:
      return undefined;
  }
}

interface FilterProps {
  event: IChartEvent;
  filter: IChartEventFilter;
}

interface PureFilterProps {
  eventName: string;
  /** Set when the filter belongs to a saved custom event; `eventName` is then only its label. */
  customEventId?: string;
  filter: IChartEventFilter;
  onRemove: (filter: IChartEventFilter) => void;
  onChangeValue: (
    value: IChartEventFilterValue[],
    filter: IChartEventFilter
  ) => void;
  onChangeOperator: (
    operator: IChartEventFilterOperator,
    filter: IChartEventFilter
  ) => void;
  // Optional: surfaces the cast-type select. Callers that don't pass it (the
  // overview/table/cohort modals) simply don't render the control.
  onChangeType?: (
    type: IChartFilterValueType,
    filter: IChartEventFilter
  ) => void;
  className?: string;
  immediateInput?: boolean;
  /** What the caller's form has against this filter. */
  error?: string;
}

export function FilterItem({ filter, event }: FilterProps) {
  const onRemove = ({ id }: IChartEventFilter) => {
    dispatch(
      changeEvent({
        ...event,
        filters: event.filters.filter((item) => item.id !== id),
        type: 'event',
      })
    );
  };

  const onChangeValue = (
    value: IChartEventFilterValue[],
    { id }: IChartEventFilter
  ) => {
    dispatch(
      changeEvent({
        ...event,
        type: 'event',
        filters: event.filters.map((item) => {
          if (item.id === id) {
            return {
              ...item,
              value,
            };
          }

          return item;
        }),
      })
    );
  };

  const onChangeOperator = (
    operator: IChartEventFilterOperator,
    { id }: IChartEventFilter
  ) => {
    dispatch(
      changeEvent({
        ...event,
        type: 'event',
        filters: event.filters.map((item) => {
          if (item.id === id) {
            return {
              ...item,
              value: item.value ? item.value.filter(Boolean).slice(0, 1) : [],
              operator,
            };
          }

          return item;
        }),
      })
    );
  };

  const onChangeType = (
    type: IChartFilterValueType,
    { id }: IChartEventFilter
  ) => {
    dispatch(
      changeEvent({
        ...event,
        type: 'event',
        filters: event.filters.map((item) => {
          if (item.id !== id) {
            return item;
          }

          // Keep the current operator if it's still valid for the new type,
          // otherwise fall back to the first allowed one (and trim the value
          // like onChangeOperator does, since the input shape may change).
          const allowed = getOperatorsForType(type);
          const operator = (allowed as readonly string[]).includes(
            item.operator
          )
            ? item.operator
            : allowed[0]!;

          return {
            ...item,
            type,
            operator,
            value:
              operator === item.operator
                ? item.value
                : item.value
                  ? item.value.filter(Boolean).slice(0, 1)
                  : [],
          };
        }),
      })
    );
  };

  const dispatch = useDispatch();
  return (
    <PureFilterItem
      className={FILTER_CARD_CLASS}
      customEventId={event.customEventId}
      eventName={event.name}
      filter={filter}
      onChangeOperator={onChangeOperator}
      onChangeType={onChangeType}
      onChangeValue={onChangeValue}
      onRemove={onRemove}
    />
  );
}

const BOOLEAN_VALUE_ITEMS = [
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];

export function PureFilterItem({
  filter,
  eventName,
  customEventId,
  onRemove,
  onChangeValue,
  onChangeOperator,
  onChangeType,
  className,
  immediateInput,
  error,
}: PureFilterProps) {
  const { projectId } = useAppParams();
  const errorId = useId();

  const isBooleanSessionFilter = filter.name === 'session.is_bounce';
  const isPerformedEventFilter = filter.name === 'session.performed_event';
  const isNumericFilter = getNumericFilterField(filter) !== undefined;
  // The filters above have a fixed shape (yes/no, event select, number), so
  // the cast-type control doesn't apply to them. Also requires the caller to
  // opt in by passing onChangeType.
  const showTypeSelect =
    !!onChangeType &&
    !isBooleanSessionFilter &&
    !isPerformedEventFilter &&
    !isNumericFilter;
  // Only the free-text input path (gt/gte/lt/lte) carries a single typed value
  // we can validate inline; is/isNot use a multi-value combobox.
  const usesTypedInput =
    showTypeSelect && filter.operator !== 'is' && filter.operator !== 'isNot';
  const valueError = usesTypedInput
    ? validateFilterValue(
        filter.value[0] != null ? String(filter.value[0]) : '',
        filter.type
      )
    : undefined;

  const potentialValues = usePropertyValues({
    event: eventName,
    customEventId,
    property: filter.name,
    projectId,
    // session.* filters live on the sessions row, not on event properties.
    // The standard property-values endpoint can't enumerate them, so we
    // bypass the lookup entirely.
    enabled: !filter.name.startsWith('session.'),
  });

  const eventNames = useEventNames({
    projectId,
    anyEvents: false,
    enabled: isPerformedEventFilter,
  });

  const valuesCombobox =
    potentialValues.map((item) => ({
      value: item,
      label: item,
    })) ?? [];

  const removeFilter = () => {
    onRemove(filter);
  };

  const changeFilterValue = (value: IChartEventFilterValue[]) => {
    onChangeValue(value, filter);
  };

  const changeFilterOperator = (operator: IChartEventFilterOperator) => {
    onChangeOperator(operator, filter);
  };

  const changeFilterType = (type: IChartFilterValueType) => {
    onChangeType?.(type, filter);
  };

  const renderValueControl = () => {
    if (isBooleanSessionFilter) {
      return (
        <Combobox
          className="w-full"
          items={BOOLEAN_VALUE_ITEMS}
          onChange={(v) => changeFilterValue([v])}
          placeholder="Yes / No"
          size="sm"
          value={filter.value[0] === undefined ? null : String(filter.value[0])}
          variant="input"
        />
      );
    }

    if (isPerformedEventFilter) {
      return (
        <ComboboxEvents
          className="w-full"
          items={eventNames}
          onChange={(v: string) => changeFilterValue([v])}
          placeholder="Select event"
          searchable
          size="sm"
          value={filter.value[0] ? String(filter.value[0]) : null}
          variant="input"
        />
      );
    }

    if (isNumericFilter && NUMERIC_FILTER_OPERATORS.includes(filter.operator)) {
      return (
        <NumericFilterValue
          filter={filter}
          immediate={immediateInput}
          onChange={changeFilterValue}
          suggestions={potentialValues}
        />
      );
    }

    if (filter.operator === 'is' || filter.operator === 'isNot') {
      return (
        <ComboboxAdvanced
          className="w-full"
          items={valuesCombobox}
          onChange={changeFilterValue}
          placeholder="Select..."
          size="sm"
          value={filter.value}
        />
      );
    }

    return (
      <InputEnter
        aria-invalid={!!(valueError || error)}
        error={valueError}
        immediate={immediateInput}
        onChangeValue={(value) => changeFilterValue([value])}
        size="sm"
        value={filter.value[0] ? String(filter.value[0]) : ''}
      />
    );
  };

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <div className="flex min-h-6 items-center gap-1.5 text-muted-foreground text-xs">
        <FilterIcon className="shrink-0" size={12} />
        <RenderDots className="min-w-0 font-medium" truncate>
          {filter.name}
        </RenderDots>
        <Button
          aria-label="Delete filter"
          className="ml-auto size-6 text-muted-foreground hover:text-foreground"
          onClick={removeFilter}
          size="icon"
          variant="ghost"
        >
          <XIcon size={14} />
        </Button>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {showTypeSelect && (
          <FilterTypeSelect onChange={changeFilterType} value={filter.type} />
        )}
        <FilterOperatorSelect
          allowedOperators={
            isNumericFilter ? NUMERIC_FILTER_OPERATORS : undefined
          }
          onChange={changeFilterOperator}
          type={filter.type}
          value={filter.operator}
        />
        <fieldset
          aria-describedby={error ? errorId : undefined}
          aria-label={`${filter.name} value`}
          className="min-w-40 flex-1"
        >
          {renderValueControl()}
        </fieldset>
      </div>
      {valueError && <p className="text-destructive text-xs">{valueError}</p>}
      {error && (
        <p className="text-destructive text-xs" id={errorId} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
