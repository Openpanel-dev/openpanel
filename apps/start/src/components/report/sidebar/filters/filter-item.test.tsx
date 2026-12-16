// @vitest-environment jsdom

import type { IChartEventFilter } from '@openpanel/core/modules/report/report.constants';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { PureFilterItem } from './FilterItem';
import { TooltipProvider } from '@/components/ui/tooltip';

vi.mock('@/hooks/use-app-params', () => ({
  useAppParams: () => ({ projectId: 'project' }),
}));
vi.mock('@/hooks/use-event-names', () => ({ useEventNames: () => [] }));
vi.mock('@/hooks/use-property-values', () => ({
  usePropertyValues: () => [],
}));

function filterItem(
  filter: Partial<IChartEventFilter>,
  onChangeValue = vi.fn()
) {
  return (
    <TooltipProvider>
      <PureFilterItem
        eventName="*"
        filter={{
          id: 'filter',
          name: 'session.duration',
          operator: 'gt',
          value: [],
          ...filter,
        }}
        onChangeOperator={vi.fn()}
        onChangeType={vi.fn()}
        onChangeValue={onChangeValue}
        onRemove={vi.fn()}
      />
    </TooltipProvider>
  );
}

function renderFilter(filter: Partial<IChartEventFilter>) {
  const onChangeValue = vi.fn();
  render(filterItem(filter, onChangeValue));
  return onChangeValue;
}

function enter(text: string) {
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

describe('PureFilterItem on a numeric field', () => {
  afterEach(cleanup);

  test('stores entered seconds as milliseconds', () => {
    const onChangeValue = renderFilter({});
    enter('2');
    expect(onChangeValue).toHaveBeenCalledWith(['2000'], expect.anything());
  });

  test('shows a saved millisecond value in seconds', () => {
    renderFilter({ value: ['2000'] });
    expect(screen.getByLabelText('Value in seconds')).toHaveProperty(
      'value',
      '2'
    );
  });

  test('refuses text instead of sending it to the query', () => {
    const onChangeValue = renderFilter({ value: ['2000'] });
    enter('abc');
    expect(screen.getByText('Not a valid number')).toBeTruthy();
    expect(onChangeValue).not.toHaveBeenCalled();
  });

  test('drops the error when the operator changes', () => {
    const { rerender } = render(filterItem({ value: ['2000'] }));
    enter('abc');
    expect(screen.getByText('Not a valid number')).toBeTruthy();
    rerender(filterItem({ value: ['2000'], operator: 'is' }));
    expect(screen.queryByText('Not a valid number')).toBeNull();
    rerender(filterItem({ value: ['2000'] }));
    expect(screen.queryByText('Not a valid number')).toBeNull();
  });

  test('drops the error when the saved value is reset', () => {
    const { rerender } = render(filterItem({ value: ['2000'] }));
    enter('abc');
    rerender(filterItem({ value: [] }));
    expect(screen.queryByText('Not a valid number')).toBeNull();
    expect(screen.getByRole('textbox')).toHaveProperty('value', '');
  });

  test('clears the value when the input is emptied', () => {
    const onChangeValue = renderFilter({ value: ['2000'] });
    enter('');
    expect(onChangeValue).toHaveBeenCalledWith([], expect.anything());
  });

  test('has no value type to pick, unlike a text property', () => {
    renderFilter({ type: 'string' });
    expect(screen.queryByText('Text')).toBeNull();
    cleanup();
    renderFilter({ name: 'properties.price', type: 'string' });
    expect(screen.getByText('Text')).toBeTruthy();
  });
});
